import type { DecisionRecord, MessageRecord } from "@/types";

export const INTAKE_WELCOME = "姐妹儿咨询减肥填一下\n身高：\n体重：\n想瘦多少\n有没有打过减肥针：\n真实年龄：\n\n麻烦姐妹儿认真填写，我才能更好的给您解答。聊天的人比较多，回复有点慢，但是我会回复的，给我点时间.我一个一个解答，多多包含";

type IntakeField = "height" | "weight" | "targetLoss" | "used" | "productOrVersion" | "dose" | "lastUsed";
export type IntakeAnswers = Partial<Record<Exclude<IntakeField, "used">, true>> & { used?: boolean };

export interface IntakeState {
  flags: IntakeAnswers;
  awaiting?: IntakeField;
  recommendationSent?: true;
  asked?: Partial<Record<IntakeField, true>>;
}

const HEIGHT_WEIGHT_PROMPT = "身高体重多少呀";
const PROMPTS: Record<IntakeField, string> = {
  height: "身高多少呀",
  weight: "体重多少呀",
  targetLoss: "想瘦多少呀",
  used: "有没有打过减肥针呀",
  productOrVersion: "之前打的什么版本呀",
  dose: "之前打到什么剂量了",
  lastUsed: "停用多久了",
};

const HEIGHT = /(?:身高\s*:?\s*(?:1\.\d{1,2}|1\d{2}|2[01]\d|一米[一二三四五六七八九零\d]{1,2})|(?:1\.\d{1,2}\s*(?:m|米)|1\d{2}\s*(?:cm|厘米)|一米[一二三四五六七八九零\d]{1,2}))/i;
const WEIGHT = /(?:体重\s*:?\s*\d{2,3}(?:\.\d+)?(?:\s*(?:斤|公斤|kg|千克))?|\d{2,3}(?:\.\d+)?\s*(?:多)?(?:斤|公斤|kg|千克))/i;
const TARGET_LOSS = /(?:想瘦(?:多少)?|目标(?:瘦|减|掉|体重)?|打算(?:瘦|减)|减(?:个|掉)?|瘦(?:个|掉|到)?)\s*:?\s*\d+(?:\.\d+)?(?:\s*[-~～到至]\s*\d+(?:\.\d+)?)?\s*(?:斤|公斤|kg|千克)?/gi;
const HEIGHT_WEIGHT_PAIR = /^(?:1\.\d{1,2}|1\d{2}|2[01]\d)\s*(?:cm|厘米|m|米)?[\s,，/、]+\d{2,3}(?:\.\d+)?\s*(?:斤|公斤|kg|千克)?$/i;
const SHORT_HEIGHT = /^(?:1\.\d{1,2}|1\d{2}|2[01]\d)\s*(?:cm|厘米|m|米)?$/i;
const SHORT_WEIGHT = /^\d{2,3}(?:\.\d+)?\s*(?:斤|公斤|kg|千克)?$/i;
const SHORT_TARGET_LOSS = /^\d+(?:\.\d+)?(?:\s*[-~～到至]\s*\d+(?:\.\d+)?)?\s*(?:斤|公斤|kg|千克)?$/i;
const PRODUCT = /日版|孟版|珠峰|礼来|杰西卡|替西帕肽|替西帕泰|替尔泊肽|替尔|替C|穆峰达|司美格鲁肽|诺和泰|诺和盈|Ozempic|Wegovy|Mounjaro|Zepbound/i;
const PRODUCT_DETAIL = /(?:之前|以前|上次)(?:打|用)的(?:是)?[ \t]*:?[ \t]*(?!(?:我)?(?:忘|不记得|记不清|不清楚|不知道|不是|什么|啥))[^是:\d\s,。!?;][^\s,。!?;]{1,23}/;
const TIME = /(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|\d{4}[-/]\d{1,2}[-/]\d{1,2}|(?:上上|上|这)(?:(?:周|星期)[一二三四五六日天]?|个月|月)|(?:前天|昨天|昨晚|今天|刚刚|前几天)|(?:半|[一二两三四五六七八九十几\d]+)(?:个)?(?:天|周|星期|月|年)(?:前|了|左右)?/;
const FORM_LABEL = /(?:身高|体重|真实年龄|年龄|想瘦多少|有没有打过减肥针|是否打过减肥针)\s*[:：]|^想瘦多少(?=[ \t]*(?:\d|$))/gm;
const USE_LABEL = /(?:有没有|是否)打过减肥针\s*:\s*/;
const USE_ANSWER = new RegExp(String.raw`(?:打|用)过(?=(?:任何)?(?:减肥针|针)|[\d一二两三四五六七八九十几]+\s*(?:针|次)|${PRODUCT.source}|但|不过|后来|[\s,。!]|$)`, "i");
const ACTIVE_OR_PAST_PRODUCT_USE = new RegExp(String.raw`(?:刚|正在|现在|目前|一直|之前|以前|上次|昨天|前天|上周|上个月)?(?:打|用|注射)(?:了|过|到|着|的)?\s*(?:${PRODUCT.source})`, "i");
const PAST_DOSE_USE = /(?:打|用)到\s*\d+(?:\.\d+)?/;
const DOSE_ANSWER = /^(?:(?:我)?(?:之前|以前|上次|最后|当时)?\s*(?:的?剂量|(?:打|用)(?:到|了|过|的)?)(?:是)?[ \t]*:?[ \t]*)?(?:\d+(?:\.\d+)?|[零一二两三四五六七八九十]+(?:点[零一二三四五六七八九]+)?)[ \t]*(?:mg|毫克|ml|毫升|单位|格)?(?:的|左右|了)?[。!！]?$/i;

export function isIntakeWelcome(message: string): boolean {
  return message === INTAKE_WELCOME || message.startsWith("姐妹儿咨询减肥填一下\n")
    || message === "姐妹儿您好，想咨询减重可以直接给我留言。";
}

export function isShortDoseAnswer(message: string): boolean {
  return DOSE_ANSWER.test(message.normalize("NFKC").trim());
}

export function readIntakeAnswer(message: string, state: IntakeState, previousReply?: string | null): IntakeAnswers {
  const text = message.normalize("NFKC").trim();
  const answer: IntakeAnswers = {};
  const awaiting = state.awaiting;
  const followsIntakePrompt = previousReply === undefined
    || (awaiting !== undefined && previousReply === PROMPTS[awaiting])
    || ((awaiting === "height" || awaiting === "weight") && previousReply === HEIGHT_WEIGHT_PROMPT)
    || (awaiting === "productOrVersion" && previousReply === "之前打的什么呀")
    || (awaiting === "lastUsed" && previousReply === "最近多久打的");

  const isShortTargetLoss = followsIntakePrompt && awaiting === "targetLoss" && SHORT_TARGET_LOSS.test(text);
  const textWithoutTargetLoss = text.replace(TARGET_LOSS, " ");
  if (isShortTargetLoss || textWithoutTargetLoss !== text) answer.targetLoss = true;
  if (HEIGHT.test(text)) answer.height = true;
  if (!isShortTargetLoss && WEIGHT.test(textWithoutTargetLoss)) answer.weight = true;
  if (followsIntakePrompt && awaiting === "height") {
    if (HEIGHT_WEIGHT_PAIR.test(text)) {
      answer.height = true;
      answer.weight = true;
    } else if (SHORT_HEIGHT.test(text)) {
      answer.height = true;
    }
  } else if (followsIntakePrompt && awaiting === "weight" && SHORT_WEIGHT.test(text)) {
    answer.weight = true;
  }

  const labeledUsage = text.split(USE_LABEL)[1];
  const usageText = labeledUsage ?? text;
  const usageAnswer = usageText.split(/[\n,。!?]/, 1)[0].trim();
  const usage = USE_ANSWER.exec(usageText);
  const pastProduct = PRODUCT_DETAIL.test(text) || ACTIVE_OR_PAST_PRODUCT_USE.test(text);
  const pastDose = PAST_DOSE_USE.test(text);
  const firstTimeUse = /(?:第一次|首次|初次)(?:打|用|注射)/.test(text);
  if (usage) answer.used = !/(?:没有|没|未|不曾)\s*$/.test(usageText.slice(0, usage.index));
  else if (firstTimeUse) answer.used = false;
  else if (pastProduct || pastDose) answer.used = true;
  else if (labeledUsage !== undefined || (followsIntakePrompt && awaiting === "used")) {
    if (/^(?:没有|没|没打|没打过|没用过|从未|第一次)$/.test(usageAnswer)) answer.used = false;
    else if (/^(?:是|有|打过|打了|用过)$/.test(usageAnswer)) answer.used = true;
  }

  if (answer.used ?? state.flags.used) {
    if (pastProduct
      || ((followsIntakePrompt && awaiting === "productOrVersion" || answer.used) && PRODUCT.test(text))) answer.productOrVersion = true;
    if (/(?:剂量|打到|用到)\s*:?\s*\d|(?:打|用|剂量)[^\n,。!?]{0,20}\d+(?:\.\d+)?\s*(?:mg|毫克)/i.test(text)
      || (followsIntakePrompt && awaiting === "dose" && isShortDoseAnswer(text))) answer.dose = true;
    if ((followsIntakePrompt && awaiting === "lastUsed" || /(?:上次|最近一次|停用|停了|最后一次|刚(?:打|用)|(?:打|用)(?:过|了)?)/.test(text))
      && TIME.test(text)) answer.lastUsed = true;
  }
  return answer;
}

// 填写原表时的标签不当作客户的新问题。
export function stripIntakeLabels(message: string): string {
  return message.replace(FORM_LABEL, "");
}

export function promptNextMissingIntake(
  state: IntakeState,
  answer: IntakeAnswers = {},
): { state: IntakeState; replies: string[] } {
  const merged: IntakeAnswers = { ...state.flags, ...answer };
  const flags: IntakeAnswers = answer.used === false
    ? {
        used: false,
        ...(merged.height ? { height: true as const } : {}),
        ...(merged.weight ? { weight: true as const } : {}),
        ...(merged.targetLoss ? { targetLoss: true as const } : {}),
      }
    : merged;

  let awaiting: IntakeField | undefined;
  if (!flags.weight) awaiting = "weight";
  else if (!flags.targetLoss) awaiting = "targetLoss";
  else if (flags.used === undefined) awaiting = "used";
  else if (flags.used && !flags.productOrVersion) awaiting = "productOrVersion";
  else if (flags.used && !flags.dose) awaiting = "dose";
  else if (flags.used && !flags.lastUsed) awaiting = "lastUsed";

  const asked = awaiting ? { ...state.asked, [awaiting]: true as const } : state.asked;
  const prompt = awaiting ? PROMPTS[awaiting] : "";
  return { state: { flags, awaiting, asked }, replies: prompt ? [prompt] : [] };
}

export function advanceIntake(state: IntakeState, answer: IntakeAnswers): { state: IntakeState; replies: string[] } | null {
  if (state.recommendationSent) return null;
  const merged: IntakeAnswers = { ...state.flags, ...answer };
  const flags: IntakeAnswers = answer.used === false
    ? {
        used: false,
        ...(merged.height ? { height: true as const } : {}),
        ...(merged.weight ? { weight: true as const } : {}),
        ...(merged.targetLoss ? { targetLoss: true as const } : {}),
      }
    : merged;
  if (flags.used === undefined && !flags.height && !flags.weight && !flags.targetLoss) return null;

  let awaiting: IntakeField | undefined;
  if (!flags.weight) awaiting = "weight";
  else if (!flags.targetLoss) awaiting = "targetLoss";
  else if (flags.used === undefined) awaiting = "used";
  else if (flags.used && !flags.productOrVersion) awaiting = "productOrVersion";
  else if (flags.used && !flags.dose) awaiting = "dose";
  else if (flags.used && !flags.lastUsed) awaiting = "lastUsed";

  if (awaiting && state.asked?.[awaiting]) {
    return awaiting === state.awaiting ? { state: { ...state, flags }, replies: [] } : null;
  }
  const asked = awaiting ? { ...state.asked, [awaiting]: true as const } : state.asked;
  const prompt = awaiting ? PROMPTS[awaiting] : "好的宝子";
  return { state: { flags, awaiting, asked }, replies: [prompt] };
}

export function restoreIntakeState(messages: MessageRecord[], decisions: DecisionRecord[]): IntakeState {
  const intakeDecisions = new Map(decisions.filter((decision) => decision.matchedEvidence.includes("opening_intake"))
    .map((decision) => [decision.messageId, decision]));
  let state: IntakeState = { flags: {} };
  for (const message of messages) {
    const decision = intakeDecisions.get(message.id);
    if (!decision) continue;
    const savedState = decision.toolResult?.openingIntake as IntakeState | undefined;
    state = savedState ?? advanceIntake(state, readIntakeAnswer(message.content, state))?.state ?? state;
  }
  return state;
}
