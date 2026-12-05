import { getFoundationModelConfig, isFoundationModelConfigured, MODEL_REQUEST_TIMEOUT_MS } from "./foundationModelConfig";
import {
  buildStateContext,
  OrderReplyPlan,
  StateContext,
  POLICY_FACTS,
  ORDER_FACTS,
  type OrderFactId,
  AnswerPrecision,
  AskedDimension,
  validateOrderPlan,
} from "./stateContext";
import { DealStage } from "@/types";

interface GraphMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

// 模型只选择订单问题的维度和证据，程序使用原有业务口径或已确认订单事实回复。

function extractJsonObject(rawText: string): string {
  const trimmed = rawText.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("模型未返回合法 JSON");
  return trimmed.slice(start, end + 1);
}

async function callModelJson(
  messages: Array<{ role: string; content: string }>,
  temperature: number,
): Promise<Record<string, unknown>> {
  const config = await getFoundationModelConfig();
  const response = await fetch(`${config.baseUrl}${config.chatCompletionsPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
    signal: AbortSignal.timeout(MODEL_REQUEST_TIMEOUT_MS),
    body: JSON.stringify({
      model: config.model,
      temperature,
      response_format: { type: "json_object" },
      messages,
    }),
  });
  if (!response.ok) throw new Error(`模型调用失败: ${response.status}`);
  const payload = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const raw = payload.choices?.[0]?.message?.content;
  if (!raw) throw new Error("模型未返回 JSON");
  return JSON.parse(extractJsonObject(raw)) as Record<string, unknown>;
}

function formatHistory(history: GraphMessage[]): string {
  return history.length === 0 ? "无" : history.map((item) => `${item.role}: ${item.content}`).join("\n");
}

function describeContext(ctx: StateContext): string {
  const policyLines = ctx.policy.map((id) => {
    const p = POLICY_FACTS[id];
    return `  - ${id} [${p.kind}${p.window ? ", " + p.window : ""}] = ${p.statement}${p.note ? "；" + p.note : ""}`;
  });
  const orderIds = [...ctx.confirmed, ...ctx.unknown];
  return [
    `当前阶段: ${ctx.stageLabel} (${ctx.stage})`,
    `运单号: ${ctx.trackingNo ?? "无"}`,
    `confirmed 订单事实（本单已发生，可断言）: ${ctx.confirmed.length ? ctx.confirmed.join(", ") : "（无）"}`,
    `unknown 订单事实（尚未确认，只能表述为「还没确定」）: ${ctx.unknown.join(", ")}`,
    `可用业务口径 POLICY（通用规则/SLA，可引用）:`,
    ...policyLines,
    "",
    "【订单事实 id 含义】",
    ...orderIds.map((id) => `- ${id} = ${ctx.factsMeaning[id] ?? ""}`),
  ].join("\n");
}

function parsePlan(raw: Record<string, unknown>): OrderReplyPlan {
  const dimension = (["ship_time", "arrival_time", "shipped_status", "flow"] as string[]).includes(String(raw.asked_dimension))
    ? (String(raw.asked_dimension) as AskedDimension)
    : "ship_time";
  const basisRaw = Array.isArray(raw.basis) ? raw.basis : [];
  const basis = basisRaw.filter((item): item is string => typeof item === "string").filter(Boolean);
  const mode = (["EXACT", "BOUNDED", "CONDITIONAL", "NON_COMMITTAL"] as string[]).includes(String(raw.answer_mode))
    ? (String(raw.answer_mode) as AnswerPrecision)
    : "NON_COMMITTAL";
  const commitmentsRaw = Array.isArray(raw.commitments) ? raw.commitments : [];
  const commitments = commitmentsRaw
    .filter((item): item is string => typeof item === "string")
    .filter((item) => item === "will_update");
  const disputedRaw = raw.disputed_premise;
  const disputed_premise =
    disputedRaw === "stock" || disputedRaw === "order_volume" || disputedRaw === "other" ? disputedRaw : null;
  return {
    asked_dimension: dimension,
    basis,
    answer_mode: mode,
    commitments,
    action: typeof raw.action === "string" ? raw.action : "answer",
    disputed_premise,
  };
}

export interface OrderReplyResult {
  reply: string;
  plan: OrderReplyPlan | null;
  precision: AnswerPrecision | null;
  violations: string[];
  redlineHit: string | null;
}

export async function planOrderReply(opts: {
  message: string;
  history: GraphMessage[];
  stage: DealStage;
  trackingNo: string | null;
  redlineCheck: (reply: string) => string | null;
}): Promise<OrderReplyResult> {
  const { message, history, stage, trackingNo, redlineCheck } = opts;
  if (!(await isFoundationModelConfigured())) {
    return { reply: "", plan: null, precision: null, violations: [], redlineHit: null };
  }
  const ctx = buildStateContext(stage, trackingNo);
  try {
    const planRaw = await callModelJson(
      [
        {
          role: "system",
          content: [
            "你是售前客服的回复规划器。只判断两件事，不写对客话术：",
            "(1) 客户真正在问哪个维度 asked_dimension：ship_time(何时/能否发出) | arrival_time(何时送达) | shipped_status(是否已发/到哪了) | flow(整个流程)。",
            "(2) 回答它该引用哪些证据 basis：只能从下方 State Context 的 id 里选，不能发明。",
            "同时问发货和送达时，asked_dimension 填 ship_time，在 basis 同时选择支持这两个问题的规则。",
            "证据规则：",
            "- 订单事实：只有 confirmed 列表里的才能引用（作为本单已发生）；unknown 的订单事实不要引用。",
            "- 业务口径 POLICY：只引用 State Context 中列出的通用规则。",
            "- 付款不是发货的充分条件：只有付款相关事实时，回答「何时发」要用 SHIP_AFTER_PAYMENT 给范围，不能断言今天能发。",
            "- 若客户在问一个你没有证据支撑的原因（比如是不是没货/单太多），basis 就不要放任何能佐证该原因的事实——本系统没有库存/订单量事实。",
            "answer_mode 按证据选择：EXACT(本单确认事实) | BOUNDED(有SLA给范围) | CONDITIONAL(有对应的一般规则/条件) | NON_COMMITTAL(无可靠依据)。",
            "disputed_premise：判断客户是否在归因于一个系统没有事实可佐证的的原因——「没货/缺货」→stock、「单太多/订单多」→order_volume、其他内部原因→other；否则填 null。",
            "commitments 填 []。",
            '只返回 JSON：{"asked_dimension": string, "basis": string[], "answer_mode": "EXACT"|"BOUNDED"|"CONDITIONAL"|"NON_COMMITTAL", "commitments": string[], "action": string, "disputed_premise": "stock"|"order_volume"|"other"|null}',
          ].join("\n"),
        },
        {
          role: "user",
          content: ["【客户消息】", message, "", "【最近历史】", formatHistory(history), "", "【State Context】", describeContext(ctx)].join("\n"),
        },
      ],
      0.05,
    );
    const plan = parsePlan(planRaw);
    const validation = validateOrderPlan(plan, ctx);

    let reply = "";
    if (!validation.disputed_premise && validation.answer_mode !== "NON_COMMITTAL") {
      const basis = validation.basis;
      const shipped = ctx.confirmed.findLast((id) => (id === "DELIVERED" || id === "IN_TRANSIT" || id === "PICKED_UP") && basis.includes(id));
      if (plan.asked_dimension === "arrival_time" && shipped === "DELIVERED") {
        reply = ORDER_FACTS.DELIVERED;
      } else if (plan.asked_dimension === "arrival_time" && basis.includes("ETA_AFTER_PICKUP")) {
        reply = POLICY_FACTS.ETA_AFTER_PICKUP.statement;
      } else if (validation.answer_mode === "EXACT" && (plan.asked_dimension === "ship_time" || plan.asked_dimension === "shipped_status")) {
        const status = shipped ?? basis.find((id) => id === "TRACKING_ISSUED");
        if (status) {
          const tracking = trackingNo ? `，运单号 ${trackingNo}` : "";
          reply = `${ORDER_FACTS[status as OrderFactId]}${tracking}`;
        }
      } else if (plan.asked_dimension === "ship_time" && basis.includes("SHIP_AFTER_PAYMENT")) {
        reply = basis.includes("ETA_AFTER_PICKUP")
          ? [POLICY_FACTS.SHIP_AFTER_PAYMENT.statement, POLICY_FACTS.ETA_AFTER_PICKUP.statement].join("，")
          : POLICY_FACTS.SHIP_AFTER_PAYMENT.statement;
      }
    }
    const redlineHit = reply ? redlineCheck(reply) : null;
    return { reply: redlineHit ? "" : reply, plan, precision: validation.answer_mode, violations: validation.violations, redlineHit };
  } catch {
    return { reply: "", plan: null, precision: null, violations: [], redlineHit: null };
  }
}
