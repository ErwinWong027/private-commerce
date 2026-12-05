import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, afterEach, before, it } from "node:test";
import { advanceIntake, INTAKE_WELCOME, readIntakeAnswer, type IntakeState } from "../src/server/intake";
import { IDENTITY_HEADER, issueIdentityToken } from "../src/server/identity";
import { PACKAGE_PHOTO_ASSETS } from "../src/server/imageAssets";
import { runPresalesSkillOrchestrator } from "../src/server/presalesOrchestrator";
import { GENERAL_FALLBACK_SYSTEM_PROMPT } from "../src/server/prompts/generalPresalesFallback";
import { EFFECT_FEEDBACK_SOURCE_QUESTION, matchMedicationFaq } from "../src/server/riskPolicy";
import { getRepository } from "../src/server/repository";
import { POST } from "../src/app/api/chat/route";
import { GET as getConversation } from "../src/app/api/conversations/[id]/route";
import type { ConversationDetail, HandoffTicketRecord, MessageRecord, PresalesDecision } from "../src/types";

const initial: IntakeState = { flags: {} };
const completeAnswer = "之前打过日版，打到5mg，停了两周";
const firstUseRecommendation = "第一次打替西从2.5剂量开始打";
const priorUseRecommendation = "建议把之前用的版本、剂量和停用时间告诉医生或药师，请他们确认是否适合恢复使用。";
const previousDb = process.env.PRESALES_DB_PATH;
const previousFoundationKey = process.env.FOUNDATION_MODEL_API_KEY;
const previousModelKey = process.env.MODEL_API_KEY;

before(() => {
  process.env.PRESALES_DB_PATH = ":memory:";
  delete process.env.FOUNDATION_MODEL_API_KEY;
  delete process.env.MODEL_API_KEY;
});
afterEach(() => getRepository().reset());
after(() => {
  getRepository().close();
  for (const [key, value] of [
    ["PRESALES_DB_PATH", previousDb], ["FOUNDATION_MODEL_API_KEY", previousFoundationKey], ["MODEL_API_KEY", previousModelKey],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const token = issueIdentityToken({ userId: "U-CUSTOMER-001", role: "customer" });
const agentToken = issueIdentityToken({ userId: "U-AGENT-001", role: "agent" });

async function send(message: string) {
  const response = await POST(new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", [IDENTITY_HEADER]: token },
    body: JSON.stringify({ sessionId: "S-001", message }),
  }));
  const body = await response.json() as { mode: "ai" | "human"; decision: PresalesDecision; turn: { reply: MessageRecord | null; ticket: HandoffTicketRecord | null }; triggeredImage: MessageRecord | null };
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

it("开场只识别既往使用资料", () => {
  assert.deepEqual(readIntakeAnswer("168 115斤 想瘦到95 21岁", initial), {});
  assert.deepEqual(readIntakeAnswer("164体重150，打过十针！", initial), { used: true });
  assert.deepEqual(readIntakeAnswer(completeAnswer, initial), { used: true, productOrVersion: true, dose: true, lastUsed: true });
  assert.deepEqual(readIntakeAnswer("之前打过十几针", initial), { used: true });
  assert.deepEqual(readIntakeAnswer("没打过减肥针", initial), { used: false });
  assert.deepEqual(readIntakeAnswer("有没有打过减肥针：打过十针", initial), { used: true });
  assert.deepEqual(readIntakeAnswer("是否打过减肥针：没有", initial), { used: false });
  assert.deepEqual(readIntakeAnswer("之前打的是5mg", { flags: { used: true }, awaiting: "productOrVersion" }), { dose: true });
  assert.deepEqual(readIntakeAnswer("之前打的是我忘了", { flags: { used: true }, awaiting: "productOrVersion" }), {});
  assert.deepEqual(readIntakeAnswer("之前打的是：\n身高160", { flags: { used: true }, awaiting: "productOrVersion" }), {});
  assert.deepEqual(readIntakeAnswer("我打过篮球。150", initial), {});
});

it("客户索要盒子图时，先发一句固定话术，再发一张包装参考图", async () => {
  const { decision, turn, triggeredImage } = await send("可以看下盒子吗");
  assert.equal(decision.subIntent, "package_photo");
  assert.equal(turn.ticket, null);
  assert.equal(decision.reply.length, 1);
  assert.ok(turn.reply?.content);
  assert.equal(turn.reply.content, decision.reply[0]);
  assert.equal(triggeredImage?.contentType, "image");
  assert.ok(PACKAGE_PHOTO_ASSETS.some((asset) => asset === triggeredImage?.mediaPath));
  assert.equal(triggeredImage?.sequence, (turn.reply?.sequence ?? 0) + 1);
  for (const asset of PACKAGE_PHOTO_ASSETS) {
    assert.ok(existsSync(path.join("public", asset.slice(1))), asset);
  }
});

it("第一条填齐时查询开场建议，保存结果并停止开场收集", async () => {
  const { decision, turn } = await send(completeAnswer);
  assert.equal(decision.needHuman, false);
  assert.equal(decision.notificationStatus, "not_applicable");
  assert.equal(turn.ticket, null);
  assert.equal(decision.toolName, "recommendation");
  assert.deepEqual(decision.toolArgs, ["--tool", "recommendation", "--use-history", "prior_use"]);
  assert.ok(decision.matchedEvidence.includes("dose_reference.prior_use"));
  assert.deepEqual(decision.toolResult, {
    use_history: "prior_use",
    reply: priorUseRecommendation,
    reference_source: "dose_reference.prior_use",
  });
  assert.deepEqual(decision.reply, ["好的宝子", priorUseRecommendation]);
  const detailResponse = await getConversation(new Request("http://localhost/api/conversations/S-001", {
    headers: { [IDENTITY_HEADER]: agentToken },
  }), { params: Promise.resolve({ id: "S-001" }) });
  assert.equal(detailResponse.status, 200);
  const { conversation } = await detailResponse.json() as { conversation: ConversationDetail };
  assert.deepEqual(conversation.tickets, []);
  assert.equal(conversation.messages.at(-1)?.content, priorUseRecommendation);
  const savedDecision = conversation.decisions.find((item) => item.matchedEvidence.includes("opening_recommendation"));
  assert.equal(savedDecision?.needHuman, false);
  assert.equal(savedDecision?.toolResult?.use_history, "prior_use");
  assert.deepEqual(savedDecision?.toolResult?.openingIntake, {
    flags: { used: true, productOrVersion: true, dose: true, lastUsed: true },
    recommendationSent: true,
  });
  const repeated = await send(completeAnswer);
  assert.notEqual(repeated.decision.subIntent, "opening_intake");
  assert.notEqual(repeated.decision.toolName, "recommendation");
  assert.equal(repeated.turn.ticket, null);
});

it("确认打过后只问版本、既往剂量、停用多久，填齐后查询下一步建议", async () => {
  const first = await send("之前打过一次");
  assert.equal(first.turn.reply?.content, "之前打的什么版本呀");
  assert.equal(first.turn.ticket, null);
  assert.equal((await send("孟版")).turn.reply?.content, "之前打到什么剂量了");
  const afterDose = await send("5.0");
  assert.equal(afterDose.turn.reply?.content, "停用多久了");
  const complete = await send("上周");
  assert.equal(complete.turn.ticket, null);
  assert.equal(complete.decision.toolName, "recommendation");
  assert.deepEqual(complete.decision.reply, ["好的宝子", priorUseRecommendation]);
  assert.equal(complete.turn.reply?.content, priorUseRecommendation);
});

it("模型识别既往剂量回答，当前剂量咨询中断问卷并静默转个体健康适配", async (t) => {
  const awaitingDose: IntakeState = { flags: { used: true }, awaiting: "dose" };
  for (const text of ["5.0", "５毫克", "五毫克", "以前打过5mg", "上次打到5了", "５格"]) {
    assert.deepEqual(readIntakeAnswer(text, awaitingDose), { dose: true }, text);
  }
  for (const text of ["5针", "不记得了"]) {
    assert.deepEqual(readIntakeAnswer(text, awaitingDose), {}, text);
  }

  assert.equal((await send("164体重150，打过十针，之前打的孟版")).turn.reply?.content, "之前打到什么剂量了");
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const classifier = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({
      intent: "unknown", confidence: 0.95, sentenceType: "non_question", intakeAnswers: { dose: true },
    }) } }],
  }));
  try {
    const historicalDose = await send("上次打到五毫克");
    assert.equal(historicalDose.decision.subIntent, "opening_intake");
    assert.equal(historicalDose.turn.reply?.content, "停用多久了");
    assert.equal(historicalDose.turn.ticket, null);

    const question = await send("那我停了一段时间，该从什么剂量开始？");
    assert.equal(question.decision.subIntent, "personal_suitability");
    assert.equal(question.decision.silentIntercept, true);
    assert.equal(question.turn.ticket?.triggerType, "个体健康适配");
    assert.equal(question.turn.reply, null);
    assert.equal(classifier.mock.callCount(), 2);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("明确从未打过时依次发送两条开场回复", async () => {
  const complete = await send("没打过");
  assert.equal(complete.turn.ticket, null);
  assert.equal(complete.decision.toolName, "recommendation");
  assert.deepEqual(complete.decision.toolArgs, ["--tool", "recommendation", "--use-history", "first_use"]);
  assert.ok(complete.decision.matchedEvidence.includes("dose_reference.first_use"));
  const expected = ["好的宝子", firstUseRecommendation];
  assert.deepEqual(complete.decision.reply, expected);
  assert.equal(complete.turn.reply?.content, expected[1]);
  const sent = getRepository().getConversation("S-001")?.messages.slice(-2);
  assert.deepEqual(sent?.map(({ actor, content }) => ({ actor, content })), expected.map((content) => ({ actor: "ai", content })));
});

it("先闲聊或咨询购买流程，随后补发开场资料仍进入问答", async () => {
  const greeting = await send("你好");
  assert.equal(greeting.decision.intent, "greeting");
  assert.notEqual(greeting.decision.subIntent, "opening_intake");
  const business = await send("怎么买的呀");
  assert.equal(business.decision.subIntent, "purchase_process");
  const later = await send(`身高：160\n体重：120\n想瘦多少15斤\n有没有打过减肥针：${completeAnswer}\n真实年龄：36`);
  assert.equal(later.decision.subIntent, "opening_intake");
  assert.equal(later.turn.ticket, null);
  assert.equal(later.decision.toolName, "recommendation");
});

it("闲聊或填写其他字段时暂停追问，后续明确补答可继续", async () => {
  for (const message of ["嗯嗯", "年龄36"]) {
    getRepository().reset();
    assert.equal((await send("之前打过一次")).turn.reply?.content, "之前打的什么版本呀");
    const skipped = await send(message);
    assert.notEqual(skipped.decision.subIntent, "opening_intake");
    assert.notEqual(skipped.turn.reply?.content, "之前打的什么版本呀");
    const dose = await send("上次打到5mg");
    assert.equal(dose.decision.subIntent, "opening_intake");
    assert.equal(dose.turn.reply, null);
    const later = await send("之前打的是日版");
    assert.equal(later.decision.subIntent, "opening_intake");
    assert.equal(later.turn.reply?.content, "停用多久了");
    assert.equal(later.turn.ticket, null);
  }
});

it("模型读取完整开场对话，接收口语化和跳着回答的资料，原问题只问一次", async (t) => {
  const turns = [
    ["以前有试过几次针", { used: true }, "之前打的什么版本呀"],
    ["最高用到五毫克", { dose: true }, null],
    ["已经停了快一个月", { lastUsed: true }, null],
    ["想起来了，停了三周左右", { lastUsed: true }, null],
    ["刚看了下，最后一次是上个月二号", { lastUsed: true }, null],
    ["之前最高用到七点五，我刚刚说错了", { dose: true }, null],
    ["我刚翻到包装了，是日版", { productOrVersion: true }, priorUseRecommendation],
  ] as const;
  let checkTurn = 0;
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const classifier = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    assert.match(messages[1].content, /【完整历史对话】/);
    assert.ok(messages[1].content.includes(INTAKE_WELCOME));
    for (const [answer] of turns.slice(0, checkTurn)) {
      assert.ok(messages[1].content.includes(answer), answer);
    }
    const [, intakeAnswers] = turns[checkTurn++];
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      intent: "unknown", confidence: 0.95, sentenceType: "non_question", intakeAnswers,
    }) } }] });
  });
  try {
    for (const [message, , expectedReply] of turns) {
      const result = await send(message);
      assert.equal(result.decision.subIntent, "opening_intake", message);
      assert.equal(result.turn.reply?.content ?? null, expectedReply, message);
      assert.equal(result.turn.ticket, null, message);
      assert.equal(result.decision.toolName, message === turns.at(-1)?.[0] ? "recommendation" : null, message);
    }
    assert.equal(classifier.mock.callCount(), turns.length);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("更正使用史后仍不重复发出已经问过的补问", () => {
  const previous = advanceIntake(initial, { used: true });
  assert.ok(previous);
  assert.equal(previous.state.awaiting, "productOrVersion");
  const corrected = advanceIntake(previous.state, { used: false });
  assert.ok(corrected);
  assert.deepEqual(corrected.state.flags, { used: false });
  assert.equal(corrected.state.awaiting, undefined);
  assert.equal(advanceIntake(corrected.state, { used: true }), null);
});

it("原版业务问题和人工意图中断开场资料收集", async (t) => {
  await send("之前打过一次");
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const classifier = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({ intent: "identity", confidence: 0.9, toolName: null, sentenceType: "question", intakeAnswers: null }) } }],
  }));
  try {
    const response = await send("没打过，你是谁？");
    assert.equal(response.decision.intent, "identity");
    assert.match(response.turn.reply?.content ?? "", /专属客服/);
    assert.equal(response.turn.ticket, null);
    assert.equal(classifier.mock.callCount(), 1);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
  const afterBusiness = await send("没打过");
  assert.equal(afterBusiness.decision.subIntent, "opening_intake");
  assert.equal(afterBusiness.turn.ticket, null);
  assert.equal(afterBusiness.decision.toolName, "recommendation");
  getRepository().reset();
  assert.equal((await send("之前打过一次")).turn.reply?.content, "之前打的什么版本呀");
  const human = await send("转人工，有什么副作用？");
  assert.equal(human.decision.silentIntercept, true);
  assert.equal(human.decision.intent, "handoff");
  assert.equal(human.turn.reply, null);
});

it("连续消息分别入库并交给模型一次判断，只发送一轮回复", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const inputs = ["我想先看看", "预算不高", "哪个版本性价比高？"];
  const classifier = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    assert.ok(messages[1].content.endsWith(`【客户最新消息】\n${inputs.join("\n")}`));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      intent: "version", subIntent: "version_recommendation", confidence: 0.95, sentenceType: "question",
    }) } }] });
  });
  try {
    const results = await Promise.all(inputs.map(send));
    assert.equal(classifier.mock.callCount(), 1);
    assert.equal(results[2].decision.subIntent, "version_recommendation");
    assert.equal(results[2].turn.reply?.content, "性价比首选孟版的");
    const conversation = getRepository().getConversation("S-001")!;
    assert.deepEqual(conversation.messages.filter((message) => message.actor === "customer").map((message) => message.content), inputs);
    assert.deepEqual(conversation.messages.slice(1).filter((message) => message.actor === "ai" && message.contentType === "text").map((message) => message.content), ["性价比首选孟版的"]);
    assert.equal(conversation.decisions.length, 1);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("模型判断期间收到补充，合并重判后只发送更新的答复", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const firstQuestion = "推荐哪个版本？";
  const followUp = "我其实想问哪个性价比高";
  let notifyModelStarted!: () => void;
  let releaseFirstCall!: () => void;
  const modelStarted = new Promise<void>((resolve) => { notifyModelStarted = resolve; });
  const firstCallHeld = new Promise<void>((resolve) => { releaseFirstCall = resolve; });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    requests.push(messages[1].content.split("【客户最新消息】\n").at(-1));
    if (requests.length === 1) {
      notifyModelStarted();
      await firstCallHeld;
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      intent: "version", subIntent: "version_recommendation", confidence: 0.95, sentenceType: "question",
    }) } }] });
  });
  try {
    const first = send(firstQuestion);
    await modelStarted;
    const second = send(followUp);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(getRepository().getConversation("S-001")?.messages.some((message) => message.content === followUp));
    releaseFirstCall();
    const [, final] = await Promise.all([first, second]);
    assert.deepEqual(requests, [firstQuestion, `${firstQuestion}\n${followUp}`]);
    assert.equal(final.turn.reply?.content, "性价比首选孟版的");
    const conversation = getRepository().getConversation("S-001")!;
    assert.deepEqual(conversation.messages.slice(1).filter((message) => message.actor === "ai" && message.contentType === "text").map((message) => message.content), ["性价比首选孟版的"]);
    assert.equal(conversation.decisions.length, 1);
  } finally {
    releaseFirstCall();
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("版本和性价比推荐各回复一句固定话术", async (t) => {
  const generic = await send("推荐哪个版本？");
  assert.equal(generic.decision.subIntent, "version_recommendation");
  assert.equal(generic.turn.reply?.content, "追求性价比选孟版，自己条件富裕选原研");
  assert.equal(generic.turn.ticket, null);

  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const classifier = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({
      intent: "version", subIntent: "version_recommendation", toolName: "all_products",
      confidence: 0.95, sentenceType: "question",
    }) } }],
  }));
  try {
    const value = await send("哪个版本性价比更高？");
    assert.equal(value.decision.subIntent, "version_recommendation");
    assert.equal(value.decision.toolName, null);
    assert.equal(value.turn.reply?.content, "性价比首选孟版的");
    assert.equal(value.turn.ticket, null);
    assert.equal(classifier.mock.callCount(), 1);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("模型识别的通用副作用咨询读取知识库，实际不适和个体风险转人工", async (t) => {
  let riskTags: Record<string, unknown> = { asks_personal_suitability: true, confidence: 0.95 };
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const classifier = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({ intent: "risk", confidence: 0.95, riskTags }) } }],
  }));
  try {
    for (const message of ["喝酒", "打了替西能饮酒吗？"]) {
      const decision = await runPresalesSkillOrchestrator({ message });
      assert.equal(decision.handoffTriggerType, "个体健康适配", message);
    }
    riskTags = { asks_side_effects: true, confidence: 0.95 };
    for (const message of ["有什么副作用？", "打完会不会头晕？"]) {
      const { reply, needHuman, subIntent, matchedEvidence } = await runPresalesSkillOrchestrator({ message });
      assert.equal(subIntent, "side_effects");
      assert.equal(needHuman, false);
      assert.equal(reply.length, 1);
      assert.match(reply[0], /副作用/);
      assert.ok(matchedEvidence.includes("policy:side_effects:answer_from_kb"));
    }
    const symptom = await runPresalesSkillOrchestrator({ message: "打完头晕正常吗？" });
    assert.equal(symptom.handoffTriggerType, "敏感功效");
    assert.deepEqual(symptom.reply, []);

    riskTags = { asks_side_effects: true, has_personal_health_context: true, confidence: 0.95 };
    const personal = await runPresalesSkillOrchestrator({ message: "我有病史，这种副作用会更多吗？" });
    assert.equal(personal.needHuman, true);
    assert.deepEqual(personal.reply, []);
    assert.equal(classifier.mock.callCount(), 6);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("效果负面反馈先确认购买来源，别家购买提交人工；单纯使用经历继续收集资料", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const classifier = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    const systemPrompt = messages[0].content;
    if (systemPrompt.startsWith("只判断客户反馈效果不理想")) {
      return Response.json({ choices: [{ message: { content: JSON.stringify({ purchaseSource: "unknown" }) } }] });
    }
    const latestMessage = messages[1].content.split("【客户最新消息】\n").at(-1);
    const payload = latestMessage === "之前打过一次"
      ? { intent: "unknown", confidence: 0.95, sentenceType: "non_question", intakeAnswers: { used: true } }
      : {
          intent: "risk", subIntent: "effect_feedback", confidence: 0.95, sentenceType: "non_question",
          riskTags: { is_negative_feedback: true, confidence: 0.95 }, intakeAnswers: null,
        };
    if (latestMessage === "我之前打过一次没啥用") {
      assert.match(systemPrompt, /实际用后效果负面反馈优先于开场资料收集/);
      assert.match(systemPrompt, /我之前打过一次没啥用.*risk \/ effect_feedback/);
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] });
  });
  try {
    const feedback = await send("我之前打过一次没啥用");
    assert.equal(feedback.decision.intent, "risk");
    assert.equal(feedback.decision.subIntent, "effect_feedback");
    assert.equal(feedback.turn.reply?.content, EFFECT_FEEDBACK_SOURCE_QUESTION);
    assert.equal(feedback.turn.ticket, null);

    const external = await send("别家");
    assert.ok(external.decision.matchedEvidence.includes("policy:effect_feedback:handoff"));
    assert.equal(external.decision.toolResult?.purchaseSource, "other_store");
    assert.equal(external.decision.silentIntercept, false);
    assert.deepEqual(external.decision.reply, ["可能买到假货了"]);
    assert.equal(external.turn.reply?.content, "可能买到假货了");
    assert.equal(external.turn.ticket?.triggerType, "效果反馈");
    assert.match(external.turn.ticket.summary, /我之前打过一次没啥用/);
    assert.match(external.turn.ticket.summary, /其他渠道购买/);

    const directExternal = await runPresalesSkillOrchestrator({ message: "在别家买的，打了没效果" });
    assert.equal(directExternal.toolResult?.purchaseSource, "other_store");
    assert.equal(directExternal.handoffTriggerType, "效果反馈");
    assert.deepEqual(directExternal.reply, ["可能买到假货了"]);

    getRepository().reset();
    const intake = await send("之前打过一次");
    assert.equal(intake.decision.subIntent, "opening_intake");
    assert.equal(intake.turn.reply?.content, "之前打的什么版本呀");
    assert.equal(classifier.mock.callCount(), 5);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("按模型识别的功效话题逐字返回知识库话术，并跳过重复回复", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  let subIntent = "appetite_effect";
  const classifier = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    assert.match(messages[0].content, /appetite_effect：询问对食欲、饱腹感的通常影响/);
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      intent: "risk", subIntent, confidence: 0.95, sentenceType: "question", riskTags: { confidence: 0.95 },
    }) } }] });
  });
  try {
    for (const [aspect, message, reply] of [
      ["appetite_effect", "打了，就不饿？", "会产生饱腹感"],
      ["single_dose_weight", "能瘦多少？", "一针能瘦3-5斤"],
      ["course_weight", "一个疗程能瘦多少？", "一个疗程能瘦8-15斤"],
    ] as const) {
      subIntent = aspect;
      const result = await send(message);
      assert.deepEqual(result.decision.reply, [reply]);
      assert.equal(result.turn.reply?.content, reply);
      assert.equal(result.turn.ticket, null);
      assert.ok(result.decision.matchedEvidence.includes(`policy:${aspect}:answer_from_kb`));
    }

    const repo = getRepository();
    const sentReplies = repo.getMetrics().ai_replies;
    const repeated = await send("一个疗程能瘦几斤？");
    assert.equal(repeated.turn.reply, null);
    assert.match(repeated.decision.boundaryDecision, /与上次 AI 回复相同，已跳过发送/);
    assert.equal(repo.getMetrics().ai_replies, sentReplies);
    assert.equal(classifier.mock.callCount(), 4);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("温度异常后的可用性按最新消息分类，商品版本仅作上下文", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const message = "这个在太阳底下放了一下午，收到后还能继续用吗？";
  const classifier = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    assert.match(messages[0].content, /本轮唯一需要分类的是【客户最新消息】/);
    assert.match(messages[0].content, /一般保存方式归 storage_conditions/);
    assert.match(messages[0].content, /归 risk，subIntent=storage_safety/);
    assert.match(messages[1].content, /日版和孟版有什么区别/);
    assert.ok(messages[1].content.endsWith(`【历史结束】\n【客户最新消息】\n${message}`));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      intent: "risk", subIntent: "storage_safety", confidence: 0.95, sentenceType: "question", riskTags: { confidence: 0.95 },
    }) } }] });
  });
  try {
    const decision = await runPresalesSkillOrchestrator({
      message,
      history: [
        { role: "user", content: "日版和孟版有什么区别？" },
        { role: "assistant", content: "两款的包装和剂型有区别。" },
      ],
    });
    assert.equal(decision.intent, "risk");
    assert.equal(decision.subIntent, "storage_safety");
    assert.equal(decision.toolName, "risk_policy");
    assert.equal(decision.needHuman, true);
    assert.deepEqual(decision.reply, []);
    assert.equal(classifier.mock.callCount(), 1);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("保质期问题后只补版本时仍走储存口径，缺失时静默建单", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  getRepository().appendMessage("S-001", "customer", "U-CUSTOMER-001", "保质期是多久");
  getRepository().appendMessage("S-001", "ai", null, "您问的是日版礼来、孟版杰西卡还是珠峰的呢？");
  const classifier = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    assert.match(messages[1].content, /保质期是多久/);
    assert.ok(messages[1].content.endsWith("【客户最新消息】\n日版"));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      intent: "version", subIntent: "details", toolName: "product", toolArgs: { version: "日版" },
      sentenceType: "non_question", confidence: 0.95,
    }) } }] });
  });
  try {
    const { decision, turn, triggeredImage } = await send("日版");
    assert.equal(decision.intent, "storage");
    assert.equal(decision.subIntent, "storage_duration");
    assert.equal(decision.toolName, null);
    assert.equal(decision.silentIntercept, true);
    assert.deepEqual(decision.reply, []);
    assert.equal(turn.ticket?.triggerType, "知识盲区");
    assert.equal(turn.reply, null);
    assert.equal(triggeredImage, null);
    assert.equal(classifier.mock.callCount(), 1);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("明确询问注射操作、部位、单支使用次数或异常储运可用性时直接提交人工", async () => {
  for (const [message, aspect] of [
    ["怎么注射", "injection_guidance"],
    ["怎么打的", "injection_guidance"],
    ["不是我说打哪里", "injection_guidance"],
    ["自动笔是不是一支，可以打三次", "injection_guidance"],
    ["一支能打几次？", "injection_guidance"],
    ["可以分成三次用吗？", "injection_guidance"],
    ["收到温度太高了是不是就用不了了", "storage_safety"],
  ] as const) {
    const result = await send(message);
    assert.equal(result.decision.intent, "risk", message);
    assert.equal(result.decision.subIntent, aspect, message);
    assert.equal(result.turn.reply, null, message);
    assert.equal(result.turn.ticket?.triggerType, "敏感功效", message);
  }
});

it("version 仍使用原用药问答，其他风险静默转人工", async (t) => {
  const mechanism = "替尔泊肽是什么原理？";
  const mechanismFaq = matchMedicationFaq(mechanism);
  assert.ok(mechanismFaq);
  const course = "一个月算一个疗程吗？";
  let prediction: Record<string, unknown> = {
    intent: "version",
    toolName: "product",
  };

  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const classifier = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({
      confidence: 0.95, sentenceType: "question", subIntent: "general", ...prediction,
    }) } }],
  }));
  try {
    for (const [value, expected] of [[0, mechanismFaq.replies[0]], [0.999, mechanismFaq.replies.at(-1)]] as const) {
      const random = t.mock.method(Math, "random", () => value);
      try {
        const decision = await runPresalesSkillOrchestrator({ message: mechanism });
        assert.equal(decision.intent, "version");
        assert.equal(decision.subIntent, "medication_mechanism");
        assert.deepEqual(decision.reply, [expected]);
        assert.equal(decision.needHuman, false);
      } finally {
        random.mock.restore();
      }
    }

    prediction = { intent: "risk", subIntent: "appetite_effect", riskTags: { asks_treatment_claim: true, confidence: 0.9 } };
    const disease = await runPresalesSkillOrchestrator({ message: "这个能治糖尿病吗？" });
    assert.ok(disease.matchedEvidence.includes("policy:treatment_claim:handoff"));
    assert.deepEqual(disease.reply, []);

    prediction = { intent: "version", toolName: "product" };
    const result = await send(course);
    assert.equal(result.decision.intent, "version");
    assert.equal(result.decision.subIntent, "medication_course");
    assert.equal(result.decision.toolName, "course");
    assert.match(result.turn.reply?.content ?? "", /四周|一个月/);
    assert.equal(result.turn.ticket, null);

    prediction = { intent: "greeting" };
    const otherIntent = await runPresalesSkillOrchestrator({ message: mechanism });
    assert.equal(otherIntent.intent, "greeting");
    assert.deepEqual(otherIntent.matchedEvidence, ["greeting_random"]);

    const dose = await runPresalesSkillOrchestrator({ message: "第一个疗程用量多少？" });
    assert.equal(dose.handoffTriggerType, "个体健康适配");
    assert.deepEqual(dose.reply, []);
    const symptom = await runPresalesSkillOrchestrator({ message: "打完头晕正常吗？" });
    assert.equal(symptom.handoffTriggerType, "敏感功效");
    assert.deepEqual(symptom.reply, []);
    assert.equal(classifier.mock.callCount(), 7);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }

  const fallback = await runPresalesSkillOrchestrator({ message: mechanism });
  assert.equal(fallback.matchedEvidence.some((item) => item.startsWith("faq:")), false);
  const effect = await runPresalesSkillOrchestrator({ message: "一个疗程能瘦多少斤？" });
  assert.ok(effect.matchedEvidence.includes("policy:effect_promise:handoff"));
  assert.deepEqual(effect.reply, []);
});

it("通用疗程时长查询知识库，模型判未知也能作答", async (t) => {
  const questions = ["一个疗程是多久", "一个疗程是两个月是吗"];
  function assertCourse(decision: PresalesDecision) {
    assert.equal(decision.intent, "version");
    assert.equal(decision.subIntent, "medication_course");
    assert.deepEqual(decision.matchedEvidence, ["usage_storage.course_reply_variants"]);
    assert.equal(decision.needHuman, false);
    assert.equal(decision.toolName, "course");
    assert.deepEqual(decision.toolArgs, ["--tool", "course"]);
    const replies = decision.toolResult?.replies;
    assert.ok(Array.isArray(replies) && replies.includes(decision.reply[0]));
    assert.match(decision.reply.join(" "), /四周|一个月/);
  }

  for (const message of questions) {
    assertCourse(await runPresalesSkillOrchestrator({ message }));
  }

  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const classifier = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({
      confidence: 0.56, intent: "unknown", sentenceType: "question", subIntent: "general",
    }) } }],
  }));
  try {
    for (const message of questions) {
      getRepository().reset();
      const { decision, turn } = await send(message);
      assertCourse(decision);
      assert.equal(turn.ticket, null);
      assert.equal(turn.reply?.content, decision.reply[0]);
    }
    assert.equal(classifier.mock.callCount(), questions.length);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("普通售前问题无专用回答时才按知识库生成兜底话术", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  let generationCalls = 0;
  let fallbackResult = {
    answerable: true,
    evidence: ["日版礼来", "一盒两支"],
    customer_reply: "日版礼来是两支装在同一盒里",
  };
  let classification = {
    intent: "unknown",
    subIntent: "general",
    sentenceType: "question",
    fallbackEligible: true,
    toolName: null,
    confidence: 0.9,
  };
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    if (messages[0].content === GENERAL_FALLBACK_SYSTEM_PROMPT) {
      generationCalls += 1;
      const { knowledge } = JSON.parse(messages[1].content);
      assert.match(knowledge, /一盒两支/);
      assert.doesNotMatch(knowledge, /dose_reference|starting_dose_mg|side_effect_reply_variants/);
      return Response.json({ choices: [{ message: { content: JSON.stringify(fallbackResult) } }] });
    }
    assert.match(messages[0].content, /fallbackEligible=true/);
    return Response.json({ choices: [{ message: { content: JSON.stringify(classification) } }] });
  });
  try {
    const supported = await send("日版礼来的两支是在同一盒里吗？");
    assert.equal(supported.turn.reply?.content, fallbackResult.customer_reply);
    assert.equal(supported.turn.ticket, null);
    assert.ok(supported.decision.matchedEvidence.includes("general_presales_fallback"));

    fallbackResult = { ...fallbackResult, evidence: ["可以到店自提"], customer_reply: "可以到店自提" };
    const unsupported = await runPresalesSkillOrchestrator({ message: "可以到店自提吗？" });
    assert.equal(unsupported.silentIntercept, true);
    assert.deepEqual(unsupported.reply, []);
    assert.equal(generationCalls, 2);

    fallbackResult = { ...fallbackResult, evidence: ["一盒两支"], customer_reply: "一盒里有 3 支" };
    const unsafeReply = await runPresalesSkillOrchestrator({ message: "包装里面是两支吗？" });
    assert.equal(unsafeReply.silentIntercept, true);
    assert.deepEqual(unsafeReply.reply, []);

    const afterSales = await runPresalesSkillOrchestrator({ message: "签收之后怎么退款？" });
    assert.equal(afterSales.silentIntercept, true);
    const risk = await runPresalesSkillOrchestrator({ message: "我第一次应该打多少剂量？" });
    assert.equal(risk.handoffTriggerType, "个体健康适配");

    classification = { ...classification, intent: "version", subIntent: "version_recommendation" };
    const fixed = await runPresalesSkillOrchestrator({ message: "哪个版本性价比高？" });
    assert.deepEqual(fixed.reply, ["性价比首选孟版的"]);
    assert.equal(generationCalls, 3);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("外部渠道猜测、注射痛感与闲聊可走真人顺着接话，仍拦截编造数字", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  let classification = {
    intent: "unknown",
    subIntent: "general",
    sentenceType: "question",
    fallbackEligible: true,
    toolName: null,
    confidence: 0.9,
  };
  let fallbackResult = {
    answerable: true,
    reply_mode: "empathy_echo",
    evidence: [] as string[],
    customer_reply: "有可能的，不同代购中间环节确实容易加价",
  };
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    if (messages[0].content === GENERAL_FALLBACK_SYSTEM_PROMPT) {
      return Response.json({ choices: [{ message: { content: JSON.stringify(fallbackResult) } }] });
    }
    assert.match(messages[0].content, /打针疼不疼/);
    return Response.json({ choices: [{ message: { content: JSON.stringify(classification) } }] });
  });
  try {
    const externalDoubt = await runPresalesSkillOrchestrator({ message: "我之前买的那贵点的是不是代购在中间的差价" });
    assert.deepEqual(externalDoubt.reply, ["有可能的，不同代购中间环节确实容易加价"]);
    assert.equal(externalDoubt.needHuman, false);
    assert.ok(externalDoubt.matchedEvidence.includes("general_presales_empathy"));

    classification = { ...classification, sentenceType: "non_question" };
    fallbackResult = {
      answerable: true,
      reply_mode: "empathy_echo",
      evidence: [],
      customer_reply: "每个人痛感不太一样，自己顺手不疼挺好的",
    };
    const chitchat = await runPresalesSkillOrchestrator({ message: "我自己打不痛" });
    assert.deepEqual(chitchat.reply, ["每个人痛感不太一样，自己顺手不疼挺好的"]);
    assert.equal(chitchat.needHuman, false);
    assert.ok(chitchat.matchedEvidence.includes("general_presales_empathy"));

    classification = { ...classification, sentenceType: "question" };
    fallbackResult = {
      answerable: true,
      reply_mode: "empathy_echo",
      evidence: [],
      customer_reply: "中间大概要贵 100 块",
    };
    const fabricatedNumber = await runPresalesSkillOrchestrator({ message: "代购一般贵多少？" });
    assert.equal(fabricatedNumber.silentIntercept, true);
    assert.deepEqual(fabricatedNumber.reply, []);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("付款意图直接生成付款承接工单，跳过自动回复和发图", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const classifier = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({
      intent: "fulfillment_payment", subIntent: "payment_methods", toolName: "fulfillment",
      sentenceType: "question", confidence: 0.9,
    }) } }],
  }));
  try {
    for (const message of ["货到付款，还是", "我现在要付款", "能用微信转账吗？"]) {
      getRepository().reset();
      const result = await send(message);
      assert.equal(result.decision.intent, "fulfillment_payment", message);
      assert.equal(result.decision.subIntent, "payment_methods", message);
      assert.equal(result.decision.silentIntercept, true, message);
      assert.equal(result.decision.toolName, null, message);
      assert.equal(result.turn.ticket?.triggerType, "付款承接", message);
      assert.equal(result.turn.reply, null, message);
      assert.equal(result.triggeredImage, null, message);
      assert.equal(getRepository().getConversation("S-001")?.dealState.stage, "awaiting_payment", message);
    }
    assert.equal(classifier.mock.callCount(), 3);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("明确要买与咨询购买流程分开，购买意向静默交人工", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const cases = [
    ["那我买一针", { intent: "fulfillment_payment", subIntent: "purchase_process" }],
    ["然后先买一针试一下", { intent: "pricing", toolName: "price" }],
    ["我想下单", { intent: "fulfillment_payment", subIntent: "purchase_intent", toolName: "product" }],
  ] as const;
  let modelTurn = 0;
  const classifier = t.mock.method(globalThis, "fetch", async () => {
    const testCase = cases[modelTurn++];
    assert.ok(testCase);
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      confidence: 0.95, sentenceType: "non_question", ...testCase[1],
    }) } }] });
  });
  try {
    for (const [message] of cases) {
      getRepository().reset();
      const { decision, turn, triggeredImage } = await send(message);
      assert.equal(decision.intent, "fulfillment_payment", message);
      assert.equal(decision.subIntent, "purchase_intent", message);
      assert.equal(decision.toolName, null, message);
      assert.equal(decision.silentIntercept, true, message);
      assert.equal(turn.ticket?.triggerType, "购买意向", message);
      assert.equal(turn.reply, null, message);
      assert.equal(triggeredImage, null, message);
      assert.equal(getRepository().getConversation("S-001")?.dealState.stage, "consulting", message);
    }
    assert.equal(classifier.mock.callCount(), cases.length);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("起购数量和运费咨询读取知识库，在开场追问期间也直接回答", async () => {
  await send("之前打过一次");

  const order = await send("几针起卖？");
  assert.equal(order.decision.subIntent, "minimum_order");
  assert.equal(order.decision.toolName, "fulfillment");
  assert.match(order.decision.reply.join(""), /孟版和珠峰可以一针起卖.*日版礼来按整盒两针出售.*两针及以上包邮/);
  assert.equal(order.turn.ticket, null);

  for (const message of ["可以只买一针吗？", "日版能单卖吗？"]) {
    const { decision, turn } = await send(message);
    assert.equal(decision.subIntent, "minimum_order", message);
    assert.match(decision.boundaryDecision, /与上次 AI 回复相同/);
    assert.equal(turn.reply, null, message);
    assert.equal(turn.ticket, null, message);
  }

  const { decision, turn } = await send("买两针包邮吗？");
  assert.equal(decision.subIntent, "freight");
  assert.equal(decision.toolName, "fulfillment");
  assert.match(turn.reply?.content ?? "", /两针及以上包邮.*单针顺丰冷链到付约 20 元/);
  const single = await send("一针邮费多少？");
  assert.equal(single.decision.subIntent, "freight");
  assert.match(single.decision.boundaryDecision, /与上次 AI 回复相同/);
  const intake = await send("之前打的是日版");
  assert.equal(intake.decision.subIntent, "opening_intake");
  assert.equal(intake.turn.reply?.content, "之前打到什么剂量了");
});

it("模型识别出起购问题时强制读取履约工具", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({
      intent: "fulfillment_payment", subIntent: "minimum_order", toolName: null,
      sentenceType: "question", confidence: 0.95,
    }) } }],
  }));
  try {
    const { decision, turn } = await send("你们的最低购买数量是多少？");
    assert.equal(decision.toolName, "fulfillment");
    assert.match(decision.reply.join(""), /一针起卖.*两针及以上包邮/);
    assert.equal(turn.ticket, null);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("单独询问怎么买走购买咨询，不建工单或发送收款码", async (t) => {
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  const classifier = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({
      intent: "fulfillment_payment", subIntent: "purchase_process", toolName: null,
      sentenceType: "question", confidence: 0.95,
    }) } }],
  }));
  try {
    const { decision, turn, triggeredImage } = await send("怎么买的呀");
    assert.equal(decision.intent, "fulfillment_payment");
    assert.equal(decision.subIntent, "purchase_process");
    assert.equal(decision.needHuman, false);
    assert.equal(turn.reply?.content, "您想了解哪个版本呢");
    assert.equal(turn.ticket, null);
    assert.equal(triggeredImage, null);
    assert.equal(classifier.mock.callCount(), 1);
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});

it("只与上轮分段回复的最后一段相同，仍发送本轮回复", async () => {
  const repo = getRepository();
  repo.appendMessage("S-001", "customer", "U-CUSTOMER-001", "你好，想问一下购买流程");
  repo.appendMessage("S-001", "ai", null, "您好，可以帮您看一下");
  repo.appendMessage("S-001", "ai", null, "您想了解哪个版本呢");

  const { turn } = await send("怎么买的呀");
  assert.equal(turn.reply?.content, "您想了解哪个版本呢");
});

it("区分一般个体适配、明确禁用和没有具体标签的风险", async (t) => {
  for (const message of ["我有糖尿病，可以打吗？", "我有甲状腺结节，但还是想买，怎么买？", "我没怀孕，能打吗？", "没有MEN2，还能打吗？"]) {
    getRepository().reset();
    const { decision, turn } = await send(message);
    assert.equal(decision.silentIntercept, true, message);
    assert.equal(turn.ticket?.triggerType, "个体健康适配", message);
    assert.equal(turn.reply, null, message);
  }

  for (const message of ["我怀孕了可以打吗", "我在哺乳期可以打吗", "确诊MEN2，还能打吗？", "我昨晚喝了一杯酒，还能打吗？"]) {
    getRepository().reset();
    const restricted = await send(message);
    assert.equal(restricted.turn.ticket?.triggerType, "敏感功效", message);
    assert.match(restricted.decision.boundaryDecision, /personal_use=do_not_use/, message);
    assert.equal(restricted.decision.silentIntercept, false, message);
    assert.ok(["不可以打", "不建议使用呢", "不可以哦"].includes(restricted.turn.reply?.content ?? ""), message);
  }

  getRepository().reset();
  process.env.FOUNDATION_MODEL_API_KEY = "local-mock-key";
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({ intent: "risk", confidence: 0.4, toolName: "compliance" }) } }],
  }));
  try {
    const unclear = await send("这个情况怎么处理呀？");
    assert.equal(unclear.turn.ticket?.triggerType, "低置信度");
    assert.equal(unclear.decision.toolName, "risk_policy");
  } finally {
    delete process.env.FOUNDATION_MODEL_API_KEY;
  }
});
