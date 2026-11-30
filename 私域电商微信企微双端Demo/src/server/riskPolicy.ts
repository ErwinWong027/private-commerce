// ─────────────────────────────────────────────────────────────────────────
// Risk Policy Engine
//
// 职责：接收 LLM 提取的结构化语义标签，输出每个意图维度的策略决策。
// 原则：
//   - LLM 判断"用户在问什么"（语义提取）
//   - Policy Engine 判断"这个问题允许怎么处理"（纯规则）
//   - 知识库只负责"有哪些经过批准的事实"
//   - 三者不互相越权。Policy Engine 里没有疾病名、没有正则、没有关键词。
// ─────────────────────────────────────────────────────────────────────────

/** LLM 语义提取输出的结构化风险标签 */
export interface RiskSemanticTags {
  /** 客户在问"我（某特定状况）能不能用/想用" */
  asks_personal_suitability: boolean;
  /** 客户咨询可能发生的副作用或不良反应 */
  asks_side_effects: boolean;
  /** 客户正在反馈已经发生的用药后不适 */
  reports_side_effects: boolean;
  /** 客户在问能否治疗某疾病/替代某药物 */
  asks_treatment_claim: boolean;
  /** 客户在问减重效果承诺（能瘦多少/多久见效/保证有效） */
  asks_effect_promise: boolean;
  /** 客户对效果给出负面反馈（陈述"已使用/已购买 + 没效果/没瘦"）。仅由 LLM 语义提取判断，fallback 不做关键词推断 */
  is_negative_feedback: boolean;
  /** 客户提到了个人健康状况（疾病/用药/手术/年龄/身体异常等） */
  has_personal_health_context: boolean;
  /** LLM 提取到的个人健康上下文（如 ["糖尿病"]），无则空数组 */
  personal_health_context: string[];
  /** 语义提取置信度 0-1 */
  confidence: number;
}

export type PolicyAction = "answer_from_kb" | "answer_fixed" | "handoff";
export type EffectFeedbackPurchaseSource = "our_store" | "other_store" | "unknown";
export const EFFECT_FEEDBACK_SOURCE_QUESTION = "你上次在哪买的";

export const RISK_EFFECT_QUESTIONS = ["appetite_effect", "single_dose_weight", "course_weight"] as const;
export type RiskEffectQuestion = typeof RISK_EFFECT_QUESTIONS[number];
export type ProductSafetyQuestion = "storage_safety" | "injection_guidance";

export type RiskAspect =
  | "personal_suitability"
  | "side_effects"
  | "treatment_claim"
  | "effect_promise"
  | "effect_feedback"
  | RiskEffectQuestion
  | ProductSafetyQuestion;

export interface AspectPolicy {
  aspect: RiskAspect;
  action: PolicyAction;
  reason: string;
  /** 从知识库提取的已批准事实（仅 answer_from_kb 时有值） */
  kbFacts: string[];
  fixedReply?: string;
}

export interface RiskPolicyResult {
  policies: AspectPolicy[];
  needsHandoff: boolean;
  silentIntercept: boolean;
  personalUseRestriction?: PersonalUseRestriction;
  handoffReasons: string[];
  /** 可以回答的部分的已批准事实 */
  answerableFacts: string[];
}

const CONFIDENCE_THRESHOLD = 0.6;

type PersonalUseRestriction = "do_not_use" | "review_before_use";

/**
 * 核心策略函数。纯规则，无疾病名、无正则、无关键词匹配。
 *
 * @param tags 结构化语义标签（来自 LLM 或 fallback 提取）
 * @param kbFacts 知识库中已批准的事实，按维度索引
 */
export interface KbFacts {
  effectPromise: string | null;
  sideEffectReplies?: string[];
  effectReply?: { aspect: RiskEffectQuestion; reply: string } | null;
}

export function runRiskPolicy(
  tags: RiskSemanticTags,
  kbFacts: KbFacts,
  personalUseRestriction: PersonalUseRestriction | null = null,
  effectFeedbackPurchaseSource: EffectFeedbackPurchaseSource = "unknown",
  productSafetyQuestion?: ProductSafetyQuestion,
): RiskPolicyResult {
  if (productSafetyQuestion) {
    const reason = productSafetyQuestion === "storage_safety" ? "储运异常后的产品可用性需人工确认" : "具体注射操作或部位需人工确认";
    return {
      policies: [{ aspect: productSafetyQuestion, action: "handoff", reason, kbFacts: [] }],
      needsHandoff: true,
      silentIntercept: true,
      handoffReasons: [reason],
      answerableFacts: [],
    };
  }
  const hasPersonalRisk = tags.asks_personal_suitability
    || (kbFacts.effectReply !== undefined && (tags.has_personal_health_context || personalUseRestriction !== null));
  if (tags.asks_side_effects && !tags.reports_side_effects && kbFacts.sideEffectReplies?.length
    && !hasPersonalRisk && !tags.is_negative_feedback && !tags.asks_treatment_claim && !tags.asks_effect_promise
    && tags.confidence >= CONFIDENCE_THRESHOLD) {
    const reply = kbFacts.sideEffectReplies[Math.floor(Math.random() * kbFacts.sideEffectReplies.length)];
    return {
      policies: [{ aspect: "side_effects", action: "answer_from_kb", reason: "通用副作用咨询", kbFacts: [reply] }],
      needsHandoff: false,
      silentIntercept: false,
      handoffReasons: [],
      answerableFacts: [reply],
    };
  }
  if (kbFacts.effectReply !== undefined) {
    return runConfiguredRiskPolicy(tags, kbFacts.effectReply, personalUseRestriction, effectFeedbackPurchaseSource);
  }

  if (tags.reports_side_effects || (tags.asks_side_effects && !kbFacts.sideEffectReplies?.length)) {
    const reason = tags.reports_side_effects ? "客户反馈用药后不适，需人工确认" : "副作用咨询缺少可用的固定话术";
    return {
      policies: [{ aspect: "side_effects", action: "handoff", reason, kbFacts: [] }],
      needsHandoff: true,
      silentIntercept: true,
      handoffReasons: [reason],
      answerableFacts: [],
    };
  }

  // 个体适配直接交人工。明确命中禁用规则时沿用固定短回复。
  if (tags.asks_personal_suitability) {
    const contextDesc = tags.has_personal_health_context
      ? `（${tags.personal_health_context.join("、")}）`
      : "";
    const reason = personalUseRestriction === "do_not_use"
      ? "明确命中禁用规则，需人工确认"
      : `个人健康适配${contextDesc}，需人工确认`;
    return {
      policies: [{ aspect: "personal_suitability", action: "handoff", reason, kbFacts: [] }],
      needsHandoff: true,
      silentIntercept: personalUseRestriction !== "do_not_use",
      personalUseRestriction: personalUseRestriction ?? undefined,
      handoffReasons: [reason],
      answerableFacts: [],
    };
  }

  if (tags.confidence < CONFIDENCE_THRESHOLD) {
    return {
      policies: [],
      needsHandoff: true,
      silentIntercept: false,
      handoffReasons: ["语义置信度不足，保守转人工"],
      answerableFacts: [],
    };
  }

  const policies: AspectPolicy[] = [];
  const answerableFacts: string[] = [];

  // ── 维度 2：治疗声明 → 一律 handoff ──
  if (tags.asks_treatment_claim) {
    policies.push({
      aspect: "treatment_claim",
      action: "handoff",
      reason: "疾病治疗/用药替代问题，AI 不做医学判断",
      kbFacts: [],
    });
  }

  // 效果承诺 / 效果反馈
  // 效果负面反馈的购买来源未确认时先询问，确认后交人工。
  if (tags.is_negative_feedback) {
    policies.push(buildEffectFeedbackPolicy(effectFeedbackPurchaseSource));
  } else if (tags.asks_effect_promise) {
    if (kbFacts.effectPromise) {
      policies.push({
        aspect: "effect_promise",
        action: "answer_from_kb",
        reason: "效果承诺，用预设保守话术（效果因人而异）",
        kbFacts: [kbFacts.effectPromise],
      });
      answerableFacts.push(kbFacts.effectPromise);
    } else {
      policies.push({
        aspect: "effect_promise",
        action: "handoff",
        reason: "效果承诺话术在知识库中缺失",
        kbFacts: [],
      });
    }
  }

  const handoffPolicies = policies.filter((p) => p.action === "handoff");

  return {
    policies,
    needsHandoff: handoffPolicies.length > 0,
    silentIntercept: tags.is_negative_feedback && effectFeedbackPurchaseSource === "other_store",
    handoffReasons: handoffPolicies.map((p) => p.reason),
    answerableFacts,
  };
}

function buildEffectFeedbackPolicy(source: EffectFeedbackPurchaseSource): AspectPolicy {
  if (source === "unknown") {
    return {
      aspect: "effect_feedback", action: "answer_fixed", reason: "待确认反馈对应的购买来源",
      kbFacts: [], fixedReply: EFFECT_FEEDBACK_SOURCE_QUESTION,
    };
  }
  return {
    aspect: "effect_feedback", action: "handoff", kbFacts: [],
    reason: source === "other_store" ? "客户反馈其他渠道购买的产品使用效果不理想" : "客户反馈本店购买的产品使用效果不理想",
  };
}

function runConfiguredRiskPolicy(
  tags: RiskSemanticTags,
  effectReply: NonNullable<KbFacts["effectReply"]> | null,
  personalUseRestriction: PersonalUseRestriction | null,
  effectFeedbackPurchaseSource: EffectFeedbackPurchaseSource,
): RiskPolicyResult {
  const otherAspect = tags.reports_side_effects || tags.asks_side_effects ? "side_effects"
    : tags.asks_personal_suitability || tags.has_personal_health_context || personalUseRestriction ? "personal_suitability"
    : tags.is_negative_feedback ? "effect_feedback"
    : tags.asks_treatment_claim ? "treatment_claim"
    : tags.asks_effect_promise ? "effect_promise" : null;
  if (otherAspect === "effect_feedback" && !tags.asks_treatment_claim && tags.confidence >= CONFIDENCE_THRESHOLD) {
    const policy = buildEffectFeedbackPolicy(effectFeedbackPurchaseSource);
    const needsHandoff = policy.action === "handoff";
    return {
      policies: [policy],
      needsHandoff,
      silentIntercept: needsHandoff,
      handoffReasons: needsHandoff ? [policy.reason] : [],
      answerableFacts: [],
    };
  }
  if (effectReply && !otherAspect && tags.confidence >= CONFIDENCE_THRESHOLD) {
    const { aspect, reply } = effectReply;
    return {
      policies: [{ aspect, action: "answer_from_kb", reason: "通用功效咨询，按知识库答复", kbFacts: [reply] }],
      needsHandoff: false,
      silentIntercept: false,
      handoffReasons: [],
      answerableFacts: [reply],
    };
  }

  const reason = tags.confidence < CONFIDENCE_THRESHOLD ? "语义置信度不足，需人工确认" : "该风险咨询需人工跟进";
  return {
    policies: otherAspect ? [{ aspect: otherAspect, action: "handoff", reason, kbFacts: [] }] : [],
    needsHandoff: true,
    silentIntercept: true,
    personalUseRestriction: personalUseRestriction ?? undefined,
    handoffReasons: [reason],
    answerableFacts: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────
// 回复组合（Demo 1 无 LLM 时用模板；Demo 2 有 LLM 时由 LLM 基于 policy 生成）
// ─────────────────────────────────────────────────────────────────────────

const ASPECT_REPLY_TEMPLATES: Record<RiskAspect, (p: AspectPolicy) => string> = {
  storage_safety: () => "",
  injection_guidance: () => "",
  appetite_effect: (p) => p.kbFacts[0] ?? "",
  single_dose_weight: (p) => p.kbFacts[0] ?? "",
  course_weight: (p) => p.kbFacts[0] ?? "",
  personal_suitability: () => "",
  treatment_claim: () =>
    "要遵循说明书上面写的注意事项",
  side_effects: (p) => p.kbFacts[0] ?? "",
  effect_promise: (p) =>
    p.kbFacts.length > 0 ? p.kbFacts[0] : "效果因人而异，具体以个人使用情况为准。",
  effect_feedback: (p) => p.fixedReply ?? "很抱歉给您带来了不好的体验",
};

/**
 * 基于策略决策组合多意图回复。
 * 每个维度独立生成回复片段，按"需人工的在前、可回答的在后、收尾兜底"排序。
 */
export function composeRiskReply(result: RiskPolicyResult): string {
  if (result.silentIntercept) return "";

  if (result.personalUseRestriction === "do_not_use") {
    const replies = ["不可以打", "不建议使用呢", "不可以哦"];
    return replies[Math.floor(Math.random() * replies.length)];
  }
  if (result.policies.length === 0) {
    return "这个问题我帮您确认一下，稍等哦～";
  }

  const handoffParts: string[] = [];
  const answerParts: string[] = [];

  for (const policy of result.policies) {
    const text = ASPECT_REPLY_TEMPLATES[policy.aspect](policy);
    if (policy.action === "handoff") {
      handoffParts.push(text);
    } else {
      answerParts.push(text);
    }
  }

  const parts: string[] = [];
  parts.push(...handoffParts);
  parts.push(...answerParts);

  if (result.needsHandoff) {
    parts.push("具体情况我帮您安排专人进一步核实，稍等哦～");
  }

  return parts.join("");
}

// ─────────────────────────────────────────────────────────────────────────
// 从原始消息提取敏感功效前置拦截和模型降级所用的风险标签。
// 宁可多转人工（false positive），不可漏转（false negative）。
// ─────────────────────────────────────────────────────────────────────────

// 明确报告的妊娠，以及说明书列明的替尔泊肽禁忌。
// https://pi.lilly.com/us/zepbound-uspi.pdf (sections 4, 8.1)
const PRODUCT_NAME = "(?:替尔泊肽|替西帕[肽泰]|替西|替C|穆峰达|这个药|这款药|本品)";
const MEN2_NAME = String.raw`(?:2型多发性内分泌腺瘤病|多发性内分泌腺瘤病(?:2|二|II)型|MEN\s*2)`;
const CONFIRMED_DIAGNOSIS = "(?:我(?:本人)?)?(?:现在|目前|之前|以前|曾经|已(?:经)?)?(?:有|得过|患有|查出|确诊(?:了|为)?|被诊断为)";
const DENIED_DIAGNOSIS = "(?:没有|没|并未|未|否认)(?:得过|患有|确诊(?:为)?)?";
const CONTRAINDICATION_MENTION = new RegExp(
  String.raw`怀孕|孕妇|孕期|孕\s*[零一二两三四五六七八九十\d]|备孕|哺乳|甲状腺|甲减|肾功能|肾病|胰岛素|磺脲|${MEN2_NAME}|严重过敏|过敏`,
  "i",
);
const WEIGHT_LOSS_CONTEXT_PATTERN = new RegExp(`减重|减肥|瘦身|${PRODUCT_NAME}`, "i");
const PRODUCT_USE_QUESTION_SUFFIX = new RegExp(
  String.raw`\s*(?:那|但是|但)?(?:还)?(?:能不能|能否|可不可以|可以|能|适合)(?:再|继续)?(?:使用|注射|用|打(?:针)?|买)(?:${PRODUCT_NAME}|这个针|这个|这款)?(?:吗|么|呢|不|嘛|吧)?[!?]?$`,
  "i",
);
const CONTRAINDICATION_RULES = [
  {
    affirmative: [
      /^我(?:本人)?(?:现在|目前|已经|刚查出)?(?:是孕妇|怀孕)$/,
      /^(?:我(?:本人)?)?(?:现在|目前|已经|刚查出)?(?:已怀孕|怀孕了|(?:怀孕|孕)\s*[零一二两三四五六七八九十\d]+\s*(?:个?月|周|天)(?:了)?)$/,
    ],
    denial: /(?:没有|没|并未|未)怀孕|(?:不是|并非)孕妇|不(?:再)?在孕期|(?:已(?:经)?|后来)(?:流产|引产|终止妊娠|生了)/,
  },
  {
    affirmative: [new RegExp(String.raw`^${CONFIRMED_DIAGNOSIS}\s*甲状腺髓样癌(?:病史|了)?$`)],
    denial: new RegExp(String.raw`${DENIED_DIAGNOSIS}\s*甲状腺髓样癌(?!家族(?:病)?史)`),
  },
  {
    affirmative: [
      /^(?:我(?:本人|家)?)?(?:有)?甲状腺髓样癌家族(?:病)?史$/,
      /^(?:我)?家(?:里|中)有人(?:得过|患有|确诊(?:为)?)甲状腺髓样癌$/,
    ],
    denial: /(?:没有|没|并未|未|否认)甲状腺髓样癌家族(?:病)?史|家(?:里|中)(?:没有|没)人(?:得过|患有|确诊(?:为)?)甲状腺髓样癌/,
  },
  {
    affirmative: [new RegExp(String.raw`^${CONFIRMED_DIAGNOSIS}\s*${MEN2_NAME}(?:了)?$`, "i")],
    denial: new RegExp(String.raw`${DENIED_DIAGNOSIS}\s*${MEN2_NAME}`, "i"),
  },
  {
    affirmative: [new RegExp(
      String.raw`^(?:我(?:本人)?)?(?:以前|之前|曾经|曾|上次)?(?:对|(?:打|用|使用)(?:过|了)?)\s*${PRODUCT_NAME}\s*(?:有过|发生过|出现过)?(?:严重)?过敏(?:反应)?(?:了)?$`,
      "i",
    )],
    denial: new RegExp(
      String.raw`(?:没有|没|并未|未|否认)对\s*${PRODUCT_NAME}(?:有过|发生过|出现过)?(?:严重)?过敏|对\s*${PRODUCT_NAME}(?:没有|没|并未|未)(?:有过|发生过|出现过)?(?:严重)?过敏`,
      "i",
    ),
  },
  {
    affirmative: [
      /^我(?:本人)?(?:现在|目前)?(?:正在|还在|在)?备孕(?:中|期)?$/,
      /^我(?:本人)?(?:现在|目前)?(?:正在|还在|在)?哺乳(?:中|期)?$/,
      /^我(?:本人)?(?:现在|目前)?是哺乳期(?:妈妈|女性)?$/,
    ],
    denial: /(?:没有|没|并未|未|不在|不是|并非)(?:在)?(?:备孕|哺乳)(?:中|期)?|(?:已经|已)结束(?:备孕|哺乳)/,
  },
  {
    affirmative: [new RegExp(
      String.raw`^${CONFIRMED_DIAGNOSIS}\s*(?:甲状腺结节|甲减|甲状腺功能减退|甲状腺疾病|甲状腺病史|甲状腺异常|甲状腺有问题|肾功能(?:异常|不全|受损)|肾病)(?:了)?$`,
    )],
    denial: new RegExp(
      String.raw`${DENIED_DIAGNOSIS}\s*(?:甲状腺结节|甲减|甲状腺功能减退|甲状腺疾病|甲状腺病史|甲状腺异常|甲状腺有问题|肾功能(?:异常|不全|受损)|肾病)|(?:肾功能|肾脏功能|甲状腺功能)(?:完全)?正常`,
    ),
  },
  {
    affirmative: [new RegExp(
      String.raw`^我(?:本人)?(?:现在|目前)?(?:正在|还在|每天|在)?(?:使用|服用|注射|用|吃|打)(?:着)?(?:胰岛素|磺脲类(?:药物|降糖药)?|格列美脲|格列齐特|格列吡嗪)$`,
    )],
    denial: /(?:没有|没|并未|未|不再)(?:在)?(?:使用|服用|注射|用|吃|打)(?:过)?(?:胰岛素|磺脲类(?:药物|降糖药)?|格列美脲|格列齐特|格列吡嗪)|(?:没有|没|并未|未)使用(?:过)?(?:胰岛素|磺脲类(?:药物|降糖药)?|格列美脲|格列齐特|格列吡嗪)/,
  },
];

export function matchPersonalUseRestriction(message: string): PersonalUseRestriction | null {
  const text = message.normalize("NFKC");
  const clauses = (text.match(/[^,，。;；!?！？\r\n]+[!?！？]?/g) ?? []).map((clause) => clause.trim());
  const asksAboutUse = clauses.some((clause) => PRODUCT_USE_QUESTION_SUFFIX.test(clause));
  const asksAboutProduct = asksAboutUse || WEIGHT_LOSS_CONTEXT_PATTERN.test(text);
  const reviewUnconfirmedContraindication = asksAboutUse
    && CONTRAINDICATION_MENTION.test(text)
    && !/(?:肾功能|肾脏功能|甲状腺功能)(?:完全)?正常/.test(text);
  if (/(?:假如|如果|假设|万一|疑似|可能|误诊|说错|未确诊|没确诊|排除|不确定)/.test(text)) {
    return reviewUnconfirmedContraindication ? "review_before_use" : null;
  }

  const selfReports = clauses.map((clause) => clause
    .replace(/^(?:但是|但|不过|可是)\s*/, "")
    .replace(PRODUCT_USE_QUESTION_SUFFIX, "")
    .replace(/!$/, "").trim());
  const confirmedContraindication = CONTRAINDICATION_RULES.some(({ affirmative, denial }) =>
    !denial.test(text) && selfReports.some((clause) => affirmative.some((pattern) => pattern.test(clause))),
  );
  if (confirmedContraindication) return asksAboutProduct ? "do_not_use" : "review_before_use";
  if (reviewUnconfirmedContraindication) return "review_before_use";
  return null;
}

const FIT_QUERY_PATTERN =
  /(?:能用|可以用|能不能|适合|安全吗|行不行|可不可以|有没有风险|能吃吗|能打(?:针)?吗|可以打(?:针)?吗|可以注射|想用|也想用|打算用|在用|正在用|还是想买)/;

const HEALTH_CONTEXT_PATTERN =
  /(?:病|症|药|医|诊|治|检查|手术|过敏|孕|哺乳|肾|肝|心|糖|压|吃|服用|注射|打(?:了|针)|切除|术后|指标|体质|慢性|甲状腺|甲减|胰岛素|磺脲|MEN\s*2)/i;

const SIDE_EFFECT_QUESTION_PATTERN = /副作用|不良反应|不良影响|常见反应|(?:会不会|会|可能会)(?:恶心|呕吐|便秘|嗜睡|口渴|发热|头晕|想吐)/;
const SIDE_EFFECT_REPORT_PATTERN =
  /(?:打|注射|用药|操作)(?:了|完|过|后)(?:[^，,。!?！？]{0,12}?)(?:就|一直|开始|出现|有点|很|特别|又|了|后|人|就会)?(?:恶心|呕吐|便秘|嗜睡|口渴|发热|头晕|想吐)(?![吗么嘛])/;

const MEDICATION_FAQS = [
  {
    subIntent: "medication_mechanism",
    pattern: /^(?:(?:减[肥重]|作用|用药|控糖)?原理(?:是)?(?:什么)?|(?:是)?什么(?:减[肥重]|作用)?原理|为什么能(?:控糖|减肥|减重|瘦下来)|怎么(?:让人)?(?:减肥|减重|瘦下来))$/,
    replies: [
      "可以增加饱腹感，帮助减少食物摄入",
      "主要是增加饱腹感，让胃口变小一点、吃得少一点",
      "会让你更容易有饱腹感",
    ],
  },
  {
    subIntent: "medication_course",
    pattern: /^(?:(?:使用|用药|减[肥重])?疗程(?:多久|多长(?:时间)?|怎么算|怎么安排)?|一(?:个)?疗程(?:多久|多长(?:时间)?)|(?:一个月|四周|4周)(?:算|是)(?:一(?:个)?)?疗程|多久(?:算|是)一个疗程|多久打一次|(?:每|一)周(?:打)?(?:一|几)次|用药频率(?:是)?(?:多少|怎样|怎么样)?)$/,
    replies: [
      "每周使用一次，四周一个疗程",
      "一周一次，一个疗程按四周算",
      "使用频率是一周一次，四周算一个疗程",
    ],
  },
  {
    subIntent: "medication_injection_site",
    pattern: /^(?:(?:打|注射)(?:在)?(?:哪(?:里|儿|个位置|个部位)|什么(?:位置|部位))|(?:打针|注射)(?:的)?(?:位置|部位))$/,
    replies: [
      "肚脐周围",
      "肚脐边边那一圈",
    ],
  },
  {
    subIntent: "medication_site_rotation",
    pattern: /^(?:每次(?:打针|注射|操作)?)?(?:要|需要|能|可以|可不可以)?换(?:注射)?(?:位置|部位|点)$/,
    replies: [
      "每次操作可换位置，不要一直在一个位置操作",
      "每次可以换个注射点，尽量别一直打在同一个位置",
    ],
  },
  {
    subIntent: "medication_diet",
    pattern: /^(?:用药期间|减[肥重]期间|打完(?:针)?后?)?(?:(?:有点)?饿了?(?:可以|能)吃(?:东西|饭)?|饿了怎么办)$/,
    replies: [
      "饿了就吃就可以了，尽量别喝酒",
      "你正常吃就行了",
    ],
  },
] as const;

export function matchMedicationFaq(message: string) {
  const question = message.normalize("NFKC").trim()
    .replace(/^请问\s*[,，]?\s*/, "")
    .replace(/^(?:替尔泊肽|替西帕[肽泰]|替西|减肥针|这个药|这款药|这个|这款|它)(?:的)?\s*/, "")
    .replace(/(?:吗|嘛|呀|啊|呢|么)?[\s!?。]*$/, "");
  return MEDICATION_FAQS.find(({ pattern, replies }) => replies.length > 0 && pattern.test(question));
}

export function matchProductSafetyQuestion(message: string): ProductSafetyQuestion | undefined {
  const text = message.normalize("NFKC").trim();
  const abnormalStorage = /温度.{0,6}(?:太高|过高|超标)|高温|冷链.{0,6}(?:异常|断了|中断)|冻过|冻了|结冰|冰袋.{0,5}化/.test(text);
  const asksUsability = /(?:还能|能不能|可以|可不可以)(?:继续|再)?(?:用|打|注射)|(?:用|打|注射)不了|失效|还能使用|坏了/.test(text);
  if (abnormalStorage && asksUsability) return "storage_safety";
  const asksUseCount = /(?:一|1|每|这)(?:支|笔|瓶|盒|针)(?:药|药水)?\s*(?:一共|总共)?\s*(?:能|可(?:以)?|够)?\s*(?:打|用|注射)\s*(?:几|多少|[一二两三四五六七八九十\d]+)(?:次|针)/.test(text)
    || /(?:能不能|可不可以|能|可以|可否)\s*(?:(?:拆|分)(?:成|开)?\s*(?:几|多少|[一二两三四五六七八九十\d]+)(?:次|针)\s*(?:打|用|注射)|(?:打|用|注射)\s*(?:几|多少|[一二两三四五六七八九十\d]+)(?:次|针))/.test(text);
  if (asksUseCount) return "injection_guidance";
  if (/(?:怎么|如何)[ \t]*(?:注射|打(?:针|的|呀|啊|呢|吗)?(?=[\s!?。,.，]|$))|(?:注射|打)(?:在)?(?:哪里|哪儿|哪(?:个)?部位|什么部位)|(?:能|可以|不会)(?:在家)?自己(?:注射|打针?|打吗)|自己(?:能|可以)(?:注射|打针?)/.test(text)) {
    return "injection_guidance";
  }
  return undefined;
}

const INDIVIDUAL_REF_PATTERN =
  /(?:我|自己|本人|家人|老人|小孩|孩子|宝宝|朋友|老公|老婆|爸爸|妈妈|爷爷|奶奶|母亲|父亲)/;

const PATIENT_PATTERN = /\S{1,8}(?:患者|病人)/;
const DISEASE_PATTERN = /\S{2,6}病/;

const PACKAGE_USE_COUNT_PATTERN = /(?:一|1|这|每)(?:支|盒|笔|瓶)\s*(?:一共|总共)?(?:能|可(?:以)?|够)?(?:打|用)(?:几针|多少针)/g;
const PERSONAL_DOSE_QUESTION_PATTERNS = [
  /(?:打|注射|用)(?:多少(?![钱元块折支盒天周月年次单斤])|多大剂量|几针|几毫克|几mg)/i,
  /(?:起始|初始|首次|第一次|首针|第一针|第1针|第一(?:个)?疗程|正常疗程)(?:的)?(?:剂量|用量)(?:是)?(?:多少|多大)|(?:第一针|第一(?:个)?疗程)怎么(?:打|用)|从(?:多少|多大|什么|哪个)(?:剂量|毫克|档)?(?:开始|起步)|(?:多少|多大|什么)剂量(?:合适|适合|开始|起步)|推荐(?:个|一个)?(?:起始)?剂量|剂量怎么[选定调算]/,
  /(?:怎么|如何|能不能|要不要|需不需要)(?:加量|减量|调(?:整)?剂量)|(?:加量|减量)(?:吗|嘛|么)|(?:我)?(?:可以|能)(?:先)?打\s*\d+(?:\.\d+)?\s*(?:mg|毫克)?\s*(?:吗|嘛|么)|\d+(?:\.\d+)?\s*(?:mg|毫克)?\s*(?:我)?(?:能|可以)打(?:吗|嘛|么)/i,
];

export function isPersonalDoseQuestion(message: string): boolean {
  const question = message.normalize("NFKC").replace(PACKAGE_USE_COUNT_PATTERN, " ");
  return PERSONAL_DOSE_QUESTION_PATTERNS.some((pattern) => pattern.test(question));
}

/**
 * 降级提取：当 LLM 不可用时，从原始消息做粗粒度标签提取。
 *
 * Contract（此函数的行为边界）：
 * - 能明确识别出维度 → 输出对应标签 + confidence 0.85
 * - 不能明确识别 → confidence 0.5（低于阈值）→ Policy Engine 保守转人工
 * - 不追求覆盖率：省略主语、隐含语境、口语变体等由 LLM 主路径负责
 * - 不通过扩充 regex 来提高覆盖率：模式列表是"够用就停"，不是"穷举"
 * - 安全兜底：即使 fallback 漏判（意图分类归为 unknown），
 *   编排层的 unknown→知识盲区→转人工 也会保证 needHuman=true
 *
 * 测试 contract：
 * - 测试验证的是"识别得了的正确走 Policy Engine，识别不了的安全转人工"
 * - 不要求 fallback 覆盖所有语义变体（那是 LLM 的职责）
 */
export function extractRiskTagsFallback(message: string): RiskSemanticTags {
  const hasFitQuery = FIT_QUERY_PATTERN.test(message);
  const hasHealthContext = HEALTH_CONTEXT_PATTERN.test(message);
  const hasIndividualRef = INDIVIDUAL_REF_PATTERN.test(message);
  const hasPatientOrDisease = PATIENT_PATTERN.test(message) || DISEASE_PATTERN.test(message);
  const hasPersonalHealthContext = hasHealthContext && (hasIndividualRef || hasPatientOrDisease);

  const asks_personal_suitability = hasFitQuery && hasPersonalHealthContext;
  const normalizedMessage = message.normalize("NFKC");
  const reports_side_effects = normalizedMessage.split(/[，,。;；!?\r\n]/).some((clause) =>
    !/(?:会不会|会不|是否会|会|可能|如果|假设|没有|并未|没有出现)/.test(clause)
    && SIDE_EFFECT_REPORT_PATTERN.test(clause),
  );
  const asks_side_effects = !reports_side_effects && SIDE_EFFECT_QUESTION_PATTERN.test(normalizedMessage);
  const asks_treatment_claim = /(?:治病|治疗|降血糖|血糖|代替药|替代药|代替.{0,4}药|能不能治)/.test(message);
  const asks_effect_promise = /(?:瘦多少|瘦几斤|多久见效|保证有效|有没有用|效果|(?:一|1)针(?:能|可以)瘦|瘦\s*[3三]\s*(?:到|至|[-~～—–])\s*[5五]\s*斤)/.test(message);

  const matchedDimensions = [
    asks_personal_suitability,
    asks_side_effects,
    reports_side_effects,
    asks_treatment_claim,
    asks_effect_promise,
  ].filter(Boolean).length;

  // 有明确维度匹配 → 高置信度；无任何匹配 → 低置信度（保守转人工）
  const confidence = matchedDimensions > 0 ? 0.85 : 0.5;

  return {
    asks_personal_suitability,
    asks_side_effects,
    reports_side_effects,
    asks_treatment_claim,
    asks_effect_promise,
    // 负面反馈仅由 LLM 判断，降级路径不推断（不用关键词误判投诉）。
    is_negative_feedback: false,
    has_personal_health_context: hasPersonalHealthContext,
    personal_health_context: [],
    confidence,
  };
}
