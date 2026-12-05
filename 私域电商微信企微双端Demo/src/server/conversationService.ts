import { getRepository } from "./repository";
import { runPresalesGraph } from "./presalesGraph";
import { rephraseRepeatedReply } from "./presalesOrchestrator";
import { applyManualAdvance, buildStageAwareShippingReply } from "./dealStage";
import { describeCustomerImage } from "./imageVision";
import { normalizeVoice } from "./mediaPipeline";
import { selectTriggeredImageAsset } from "./imageTriggers";
import { ForbiddenError } from "./identity";
import { isIntakeWelcome, restoreIntakeState } from "./intake";
import type { ConversationDetail, DealAdvanceAction, DealStage, MessageRecord } from "@/types";

export class NotFoundError extends Error {}
export class ConflictError extends Error {}

// AI 回复发送节奏（模拟真人客服）：首条消息前等待 2 秒，其余消息按 2 秒间隔逐条发出。
const AI_REPLY_INITIAL_DELAY_MS = 2000;
const AI_REPLY_INTERVAL_MS = 2000;
const CUSTOMER_MESSAGE_QUIET_MS = 700;
const CUSTOMER_MESSAGE_MAX_WAIT_MS = 2500;

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// 图片消息进入大模型输入时的唯一文案实现：历史消息与当前消息共用，避免两种格式并存。
function composeImageText(content: string, imageDescription: string | null): string {
  if (content) {
    return `${content}${imageDescription ? `（图片内容：${imageDescription}）` : "（附图片）"}`;
  }
  return imageDescription ? `[图片] ${imageDescription}` : "[图片]";
}

export function describeMessageForLlm(item: MessageRecord): string {
  if (item.contentType !== "image" || !item.mediaPath) return item.content;
  return composeImageText(item.content, item.imageDescription);
}

function normalizeForSimilarity(text: string): string {
  return text.normalize("NFKC").replace(/[\s，,。！？!?、；;：:（）()~～“”"']/g, "");
}

function isSimilarReply(candidate: string, previous: string): boolean {
  const a = normalizeForSimilarity(candidate);
  const b = normalizeForSimilarity(previous);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  if (shorter >= 6 && (a.includes(b) || b.includes(a))) return true;
  if (shorter < 8) return false;
  const bigrams = (s: string) => {
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
    return set;
  };
  const setA = bigrams(a);
  const setB = bigrams(b);
  let overlap = 0;
  for (const gram of setA) {
    if (setB.has(gram)) overlap += 1;
  }
  return overlap / Math.min(setA.size, setB.size) >= 0.65;
}

function matchesPreviousAiReply(messages: MessageRecord[], segments: string[]): boolean {
  if (!segments.length) return false;

  const recentAiTexts: string[] = [];
  for (let index = messages.length - 1; index >= 0 && recentAiTexts.length < 12; index -= 1) {
    const message = messages[index];
    if (message.actor === "agent") break;
    if (message.actor === "ai" && message.contentType === "text") recentAiTexts.push(message.content.trim());
  }
  return segments.every((segment) => recentAiTexts.some((prev) => isSimilarReply(segment, prev)));
}

interface ReceivedCustomerMessage {
  message: MessageRecord;
  receivedAt: number;
  modelText?: Promise<string>;
}

type Receipt = { mode: "human" | "queued"; message: MessageRecord; conversation: ConversationDetail | null };
type CustomerTurn = NonNullable<Awaited<ReturnType<typeof processCustomerBatch>>> | Receipt;
type QueuedCustomerMessage = ReceivedCustomerMessage & {
  resolve: (result: CustomerTurn) => void;
  reject: (error: unknown) => void;
};

const customerQueues = new Map<string, QueuedCustomerMessage[]>();

export function isAiReplying(sessionId: string): boolean {
  return customerQueues.has(sessionId);
}

export function enqueueCustomerMessage(sessionId: string, customerId: string, content: string, mediaPath: string | null = null) {
  const repo = getRepository();
  const conversation = repo.getConversation(sessionId, "customer");
  if (!conversation) throw new NotFoundError("会话不存在");
  if (conversation.customerId !== customerId) throw new ForbiddenError("无权访问该会话");
  if (conversation.status === "closed") throw new ConflictError("会话已关闭");
  const message = repo.appendMessage(sessionId, "customer", customerId, content, mediaPath);
  const updatedConversation = repo.getConversation(sessionId, "customer");
  const receipt: Receipt = {
    mode: conversation.status === "human_serving" ? "human" : "queued",
    message,
    conversation: updatedConversation
      ? { ...updatedConversation, aiReplying: conversation.status !== "human_serving" }
      : null,
  };
  if (conversation.status === "human_serving") {
    return { receipt, completion: Promise.resolve<CustomerTurn>(receipt) };
  }

  const completion = new Promise<CustomerTurn>((resolve, reject) => {
    const entry = { message, receivedAt: Date.now(), resolve, reject };
    const queue = customerQueues.get(sessionId);
    if (queue) {
      queue.push(entry);
    } else {
      const first = [entry];
      customerQueues.set(sessionId, first);
      void drainCustomerQueue(sessionId, first);
    }
  });
  return { receipt, completion };
}

async function drainCustomerQueue(sessionId: string, queue: QueuedCustomerMessage[]) {
  while (queue.length) {
    const deadline = Math.min(
      queue[0].receivedAt + CUSTOMER_MESSAGE_MAX_WAIT_MS,
      queue.at(-1)!.receivedAt + CUSTOMER_MESSAGE_QUIET_MS,
    );
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      await sleep(remaining);
      continue;
    }

    const batch = queue.slice();
    try {
      const result = await processCustomerBatch(sessionId, batch, () => queue.length > batch.length);
      if (!result) continue;
      queue.splice(0, batch.length);
      for (const entry of batch) {
        entry.resolve(entry === batch.at(-1) ? result : {
          mode: result.mode === "human" ? "human" : "queued",
          message: entry.message,
          conversation: result.conversation,
        });
      }
    } catch (error) {
      queue.splice(0, batch.length);
      for (const entry of batch) entry.reject(error);
    }
  }
  customerQueues.delete(sessionId);
}

async function prepareCustomerMessage(customerMessage: MessageRecord): Promise<string> {
  const repo = getRepository();
  const { content, mediaPath } = customerMessage;
  let aiMessage = content || "[图片]";
  if (mediaPath) {
    if (customerMessage.contentType === "voice") {
      const voice = await normalizeVoice(mediaPath);
      const transcript = voice.transcript || null;
      if (transcript) {
        repo.setMessageContent(customerMessage.id, transcript);
        aiMessage = transcript;
      } else {
        aiMessage = "[语音]";
      }
      const asset = repo.createMediaAsset({
        kind: "voice",
        localPath: mediaPath,
        transcript,
        extracted: transcript,
        confidence: voice.confidence,
        needsManualConfirm: true,
        messageId: customerMessage.id,
      });
      repo.linkMediaAsset(customerMessage.id, asset.id);
    } else {
      const imageDescription = await describeCustomerImage(mediaPath);
      if (imageDescription) {
        repo.setMessageImageDescription(customerMessage.id, imageDescription);
      }
      const asset = repo.createMediaAsset({
        kind: "image",
        localPath: mediaPath,
        extracted: imageDescription,
        confidence: imageDescription ? 0.5 : 0,
        needsManualConfirm: true,
        messageId: customerMessage.id,
      });
      repo.linkMediaAsset(customerMessage.id, asset.id);
      aiMessage = composeImageText(content, imageDescription);
    }
  }
  return aiMessage;
}

async function processCustomerBatch(sessionId: string, batch: ReceivedCustomerMessage[], hasNewMessages: () => boolean) {
  const repo = getRepository();
  const conversation = repo.getConversation(sessionId, "customer");
  if (!conversation) throw new NotFoundError("会话不存在");
  if (conversation.status === "closed") throw new ConflictError("会话已关闭");
  const customerMessage = batch.at(-1)!.message;
  if (conversation.status === "human_serving") {
    return { mode: "human" as const, message: customerMessage, conversation };
  }

  const modelMessages: string[] = [];
  for (const entry of batch) {
    entry.modelText ??= prepareCustomerMessage(entry.message);
    modelMessages.push(await entry.modelText);
  }
  if (hasNewMessages()) return null;
  const aiMessage = modelMessages.join("\n");
  const content = batch.map(({ message }) => message.content).filter(Boolean).join("\n");
  const hasMedia = batch.some(({ message }) => message.mediaPath !== null);
  const historyMessages = conversation.messages.filter((message) =>
    message.actor !== "customer" || message.sequence < batch[0].message.sequence);
  const openingMessage = historyMessages[0];
  const canCollectIntake = openingMessage?.actor === "ai" && isIntakeWelcome(openingMessage.content)
    && conversation.dealState.stage === "consulting"
    && !conversation.tickets.some((ticket) => ticket.status !== "resolved" || ticket.triggerType === "推荐");
  const savedIntake = content && !hasMedia && canCollectIntake
    ? restoreIntakeState(historyMessages, conversation.decisions)
    : undefined;
  const intake = savedIntake?.recommendationSent ? undefined : savedIntake;
  const history = (intake ? historyMessages : historyMessages.slice(-8)).map((item) => ({
    role: item.actor === "customer" ? "user" as const : item.actor === "system" ? "system" as const : "assistant" as const,
    content: describeMessageForLlm(item),
  }));
  // 图片描述必须随 aiMessage 一起进入编排，否则识图结果不会影响回复。
  const { decision: proposedDecision, nextStage, intakeState } = await runPresalesGraph({
    message: aiMessage, history, dealState: conversation.dealState, intake,
  });
  if (hasNewMessages()) return null;
  if (repo.getSessionStatus(sessionId) === "human_serving") {
    return { mode: "human" as const, message: customerMessage, conversation: repo.getConversation(sessionId, "customer") };
  }
  // 纯图片消息（无文字说明）不驱动成交阶段：视觉模型的自由文本不能当作事实凭据，
  // 阶段推进必须来自客户文字确认或客服手动操作。
  const imageOnly = hasMedia && !content;
  let decision = proposedDecision;
  if (!proposedDecision.silentIntercept && matchesPreviousAiReply(historyMessages, proposedDecision.reply)) {
    const rephrased = await rephraseRepeatedReply(content, proposedDecision.reply.join(" "), history);
    decision = rephrased
      ? {
          ...proposedDecision,
          reply: rephrased,
          boundaryDecision: `${proposedDecision.boundaryDecision}（原回复与上次相同，已换表达重说）`,
        }
      : {
          ...proposedDecision,
          reply: [],
          boundaryDecision: `${proposedDecision.boundaryDecision}（与上次 AI 回复相同，已跳过发送）`,
        };
  }
  const segments = decision.silentIntercept ? [] : decision.reply.filter(Boolean);
  // 第一段还没发出时，新消息可以和当前批次一起重新判断。
  if (hasNewMessages()) return null;
  if (!intakeState && segments.length) await sleep(AI_REPLY_INITIAL_DELAY_MS);
  if (hasNewMessages()) return null;
  const sessionStatus = repo.getSessionStatus(sessionId);
  if (sessionStatus === "human_serving") {
    return { mode: "human" as const, message: customerMessage, conversation: repo.getConversation(sessionId, "customer") };
  }
  if (sessionStatus === "closed") throw new ConflictError("会话已关闭");
  if (!imageOnly && nextStage !== conversation.dealState.stage) {
    repo.setDealState(sessionId, { stage: nextStage, trackingNo: conversation.dealState.trackingNo });
  }
  const savedDecision = intakeState
    ? { ...decision, toolResult: { ...decision.toolResult, openingIntake: intakeState } }
    : decision;
  const baseTurn = repo.recordAutomatedDecision(sessionId, customerMessage.id, content, savedDecision);
  const sentMediaPaths = historyMessages.map((item) => item.mediaPath).filter((value): value is string => Boolean(value));
  const triggeredAsset = decision.silentIntercept ? null : selectTriggeredImageAsset({
    intent: decision.intent,
    subIntent: decision.subIntent,
    message: content,
    sentMediaPaths,
    stage: repo.getDealState(sessionId).stage,
  });
  const replyMessages: MessageRecord[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    if (!intakeState && index > 0) await sleep(AI_REPLY_INTERVAL_MS);
    if (repo.getSessionStatus(sessionId) !== "ai_serving") break;
    replyMessages.push(repo.appendMessage(sessionId, "ai", null, segments[index]));
  }
  if (replyMessages.length) repo.countAiReply(replyMessages.length);
  const reply = replyMessages.at(-1) ?? null;
  let triggeredImage: MessageRecord | null = null;
  if (triggeredAsset && repo.getSessionStatus(sessionId) === "ai_serving") {
    await sleep(AI_REPLY_INTERVAL_MS);
    if (repo.getSessionStatus(sessionId) === "ai_serving") {
      triggeredImage = repo.appendMessage(sessionId, "ai", null, "", triggeredAsset);
    }
  }
  const turn = {
    customer: baseTurn.customer,
    reply,
    ticket: baseTurn.ticket,
  };
  return { mode: "ai" as const, decision, turn, triggeredImage, conversation: repo.getConversation(sessionId, "customer") };
}

function buildProgressDraft(state: { stage: DealStage; trackingNo: string | null }, customerMessage: string): string {
  if (/单号|运单|物流|运输|到哪|进度/i.test(customerMessage)) return buildStageAwareShippingReply(state);
  switch (state.stage) {
    case "awaiting_review": return "您好，付款信息我这边正在为您核对，核对完成后会安排出单，请您稍等一下～";
    case "awaiting_shipment": return "您好，付款已核对，订单现在进入待出单阶段，生成单号后我第一时间同步您～";
    case "awaiting_pickup": return `您好，订单单号已经生成${state.trackingNo ? `，单号是 ${state.trackingNo}` : ""}，目前等待快递揽收，揽收后我再同步您～`;
    case "picked_up": return `您好，快递已经揽收${state.trackingNo ? `，单号是 ${state.trackingNo}` : ""}，正在运输中，预计揽收后 1-3 天送达～`;
    case "in_transit": return `您好，包裹目前运输中${state.trackingNo ? `，单号是 ${state.trackingNo}` : ""}，您可以凭单号查询物流进度～`;
    default: return "您好，您的订单进度我这边已经确认，会继续为您跟进，有更新第一时间同步您～";
  }
}
export function advanceDealStage(sessionId: string, action: DealAdvanceAction) {
  const repo = getRepository();
  const conversation = repo.getConversation(sessionId);
  if (!conversation) throw new NotFoundError("会话不存在");
  if (conversation.status === "closed") throw new ConflictError("会话已关闭，无法推进进度");
  const result = applyManualAdvance(conversation.dealState, action);
  if (!result.ok) throw new ConflictError(result.error || "当前进度不支持该操作");
  repo.setDealState(sessionId, result.state);
  const customerMessage = [...conversation.messages].reverse().find((message) => message.actor === "customer")?.content ?? "";
  return {
    dealState: result.state,
    note: result.note ?? null,
    draft: buildProgressDraft(result.state, customerMessage),
    conversation: repo.getConversation(sessionId),
  };
}

export function handleAgentReply(sessionId: string, agentId: string, content: string, mediaPath: string | null = null) {
  const repo = getRepository();
  const status = repo.getSessionStatus(sessionId);
  if (!status) throw new NotFoundError("会话不存在");
  if (status !== "human_serving") throw new ConflictError("客服需先接管会话");
  const message = repo.appendMessage(sessionId, "agent", agentId, content, mediaPath);
  return { message, conversation: repo.getConversation(sessionId) };
}
