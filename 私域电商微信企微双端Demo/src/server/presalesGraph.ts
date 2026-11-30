import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { DealStage, DealState, DEAL_STAGE_LABELS, PresalesDecision } from "@/types";
import { joinReplySegments } from "./replyConstraints";
import { runPresalesSkillOrchestrator, type OrchestratedPresalesDecision } from "./presalesOrchestrator";
import type { IntakeState } from "./intake";
import {
  detectRedlineViolation,
  enforceReplyDiscipline,
  isShippingQuestion,
  nextStageFromCustomer,
  StageDecisionInput,
} from "./dealStage";
import { planOrderReply } from "./presalesPlan";

// 真实的 TypeScript LangGraph 编排：把现有售前编排作为一个可复用节点，
// 再新增「读取演示进度 → 阶段校验 → 正常回复 / 人工分支」的状态图。

export interface GraphConversationMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface PresalesGraphInput {
  message: string;
  history?: GraphConversationMessage[];
  dealState: DealState;
  intake?: IntakeState;
}

export interface PresalesGraphResult {
  decision: PresalesDecision;
  nextStage: DealStage;
  stageNote: string | null;
  intakeState?: IntakeState;
}

const lastWrite = <T,>() => ({ reducer: (_prev: T, next: T) => next });

const GraphState = Annotation.Root({
  message: Annotation<string>(lastWrite<string>()),
  history: Annotation<GraphConversationMessage[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  dealState: Annotation<DealState>(lastWrite<DealState>()),
  intake: Annotation<IntakeState | undefined>(lastWrite<IntakeState | undefined>()),
  decision: Annotation<OrchestratedPresalesDecision | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  nextStage: Annotation<DealStage>({
    reducer: (_prev, next) => next,
    default: () => "consulting" as DealStage,
  }),
  stageNote: Annotation<string | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
});

type GraphStateType = typeof GraphState.State;

function toStageInput(decision: PresalesDecision): StageDecisionInput {
  return {
    intent: decision.intent,
    toolName: decision.toolName,
    subIntent: decision.subIntent,
    needHuman: decision.needHuman,
    reply: joinReplySegments(decision.reply),
  };
}

function handoffWithoutReply(
  decision: OrchestratedPresalesDecision,
  reason: "知识盲区" | "口径冲突",
  message: string,
): OrchestratedPresalesDecision {
  return {
    ...decision,
    reply: [],
    needHuman: true,
    silentIntercept: true,
    notificationStatus: "pending",
    interceptReason: "本轮已提交人工，等待客服处理。",
    handoffTriggerType: reason,
    handoffSummary: `客户问题：${message}\n需要人工核对口径后回复。`,
    boundaryDecision: `${reason}，静默转人工`,
  };
}

// 节点①：调用现有售前编排，直接复用其完整输出，不拆解内部意图与工具。
async function orchestrateNode(state: GraphStateType): Promise<Partial<GraphStateType>> {
  const decision = await runPresalesSkillOrchestrator({
    message: state.message,
    history: state.history,
    intake: state.intake,
    // 发货/时效由本图根据已确认的阶段和知识口径回复。
    delegateOrderReply: true,
  });
  return { decision };
}

// 路由：人工诉求走人工分支，其余走阶段校验分支。
function routeAfterOrchestrate(state: GraphStateType): "humanBranch" | "stageGate" {
  return state.decision?.needHuman ? "humanBranch" : "stageGate";
}

// 节点②：校验阶段和回复口径，并计算客户侧的确定性进度推进。
async function stageGateNode(state: GraphStateType): Promise<Partial<GraphStateType>> {
  const decision = state.decision;
  if (!decision) {
    return {};
  }
  const stageInput = toStageInput(decision);
  const nextStage = nextStageFromCustomer(state.dealState.stage, stageInput);

  if (isShippingQuestion(stageInput)) {
    const result = await planOrderReply({
      message: state.message,
      history: state.history,
      stage: state.dealState.stage,
      trackingNo: state.dealState.trackingNo,
      redlineCheck: (reply) => detectRedlineViolation(reply, state.dealState.stage),
    });
    const traceStep: PresalesDecision["trace"][number] = {
      id: "trace-stage-plan",
      title: "成交阶段与知识口径校验",
      stage: "output" as const,
      content: [
        `当前进度=${state.dealState.stage}（${DEAL_STAGE_LABELS[state.dealState.stage as DealStage]}）`,
        `precision=${result.precision ?? "n/a"}`,
        result.plan ? `dim=${result.plan.asked_dimension}  plan_basis=${JSON.stringify(result.plan.basis)}` : "plan=无",
        result.violations.length ? `violations=${result.violations.join(" | ")}` : "violations=none",
        result.redlineHit ? `redline_hit=${result.redlineHit}` : "redline=clear",
      ].join("\n"),
    };
    const deliveryDecision = result.reply
      ? { ...decision, reply: [result.reply] }
      : handoffWithoutReply(decision, result.redlineHit ? "口径冲突" : "知识盲区", state.message);
    return {
      decision: {
        ...deliveryDecision,
        trace: [...decision.trace, traceStep],
      },
      nextStage,
      stageNote: result.reply ? "stage_plan_reply" : "human_handoff",
    };
  }

  // 其余路径：回复与实际成交阶段冲突时交人工。
  const discipline = enforceReplyDiscipline(joinReplySegments(decision.reply), state.dealState, stageInput);
  const guardedDecision: PresalesDecision = discipline.corrected
    ? {
        ...handoffWithoutReply(decision, "口径冲突", state.message),
        trace: [
          ...decision.trace,
          {
            id: "trace-stage-guard",
            title: "成交阶段校验",
            stage: "output" as const,
            content: `当前进度=${state.dealState.stage}，命中校验=${discipline.violation}，静默转人工。`,
          },
        ],
      }
    : decision;
  return {
    decision: guardedDecision,
    nextStage,
    stageNote: discipline.corrected ? discipline.violation : null,
  };
}

// 节点③：人工分支。保留原有人工接管语义（不改写话术），但进度推进不与人工路由耦合：
// 仍按客户消息的确定性规则推进（例如"已付款"应进入「待核对」再由人工承接核对），
// 其余人工场景（敏感功效/知识盲区/点名人工等）toolName 非 fulfillment，nextStageFromCustomer 不会推进。
function humanBranchNode(state: GraphStateType): Partial<GraphStateType> {
  const decision = state.decision;
  const nextStage = decision
    ? nextStageFromCustomer(state.dealState.stage, toStageInput(decision))
    : state.dealState.stage;
  return { nextStage, stageNote: "human_handoff" };
}

const compiledGraph = new StateGraph(GraphState)
  .addNode("orchestrate", orchestrateNode)
  .addNode("stageGate", stageGateNode)
  .addNode("humanBranch", humanBranchNode)
  .addEdge(START, "orchestrate")
  .addConditionalEdges("orchestrate", routeAfterOrchestrate, {
    humanBranch: "humanBranch",
    stageGate: "stageGate",
  })
  .addEdge("stageGate", END)
  .addEdge("humanBranch", END)
  .compile();

export async function runPresalesGraph({
  message,
  history = [],
  dealState,
  intake,
}: PresalesGraphInput): Promise<PresalesGraphResult> {
  const finalState = await compiledGraph.invoke({ message, history, dealState, intake });
  if (!finalState.decision) {
    throw new Error("LangGraph 未产出售前决策");
  }
  const { intakeState, ...decision } = finalState.decision;
  return {
    decision,
    intakeState,
    nextStage: finalState.nextStage,
    stageNote: finalState.stageNote,
  };
}
