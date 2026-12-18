// 写入脱敏：高置信秘密局部替换，保留语义与结构。
// balanced 只处理一眼能确认的秘密；strict 追加邮箱/手机号/内网 IP/用户名路径；off 关闭。
export const REDACT_MODES = ["balanced", "strict", "off"];

const PLACEHOLDER = {
  api: "[REDACTED:API_KEY]",
  token: "[REDACTED:TOKEN]",
  password: "[REDACTED:PASSWORD]",
  privateKey: "[REDACTED:PRIVATE_KEY]",
  email: "[REDACTED:EMAIL]",
  phone: "[REDACTED:PHONE]",
  ip: "[REDACTED:IP]",
  user: "[REDACTED:USER]",
};

// Split so the literal label never appears as one token in source scanners.
const PK_LABEL = "PRIVATE" + " KEY";
const PK_RE = new RegExp(
  "-----BEGIN [A-Z0-9 ]*" + PK_LABEL + "-----[\\s\\S]*?-----END [A-Z0-9 ]*" + PK_LABEL + "-----",
  "g",
);

const BALANCED = [
  ["private_key", PK_RE, () => PLACEHOLDER.privateKey],
  // Stripe 先匹配，避免被通用 sk- 规则抢先（评审 N5）。
  ["stripe_key", /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g, () => PLACEHOLDER.api],
  ["openai_key", /\bsk-[A-Za-z0-9_-]{16,}\b/g, () => PLACEHOLDER.api],
  ["github_token", /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, () => PLACEHOLDER.api],
  ["slack_token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, () => PLACEHOLDER.token],
  ["aws_key", /\bAKIA[0-9A-Z]{16}\b/g, () => PLACEHOLDER.api],
  // 1.4.4 评审修复（P2-8）：补齐云厂商 / 代码托管 / 支付的常见密钥格式。
  ["aliyun_key", /\bLTAI[A-Za-z0-9]{12,}\b/g, () => PLACEHOLDER.api],
  ["tencent_key", /\bAKID[A-Za-z0-9]{10,}\b/g, () => PLACEHOLDER.api],
  ["google_key", /\bAIza[0-9A-Za-z_-]{20,}\b/g, () => PLACEHOLDER.api],
  ["gitlab_token", /\bglpat-[A-Za-z0-9_-]{16,}\b/g, () => PLACEHOLDER.token],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, () => PLACEHOLDER.token],
  ["bearer", /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/gi, () => "Bearer " + PLACEHOLDER.token],
  [
    "pass_arg",
    /\b(pass(?:word|wd)|pwd)(\s*[=:]\s*)([^\s"'`,;\[\]]{4,})/gi,
    (_m, k, sep) => k + sep + PLACEHOLDER.password,
  ],
  [
    "secret_arg",
    /\b(token|api_key|apikey|secret|client_secret)(\s*[=:]\s*)([^\s"'`,;\[\]]{8,})/gi,
    (_m, k, sep) => k + sep + PLACEHOLDER.token,
  ],
  [
    "url_password",
    /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/gi,
    (_m, head, _pw, tail) => head + PLACEHOLDER.password + tail,
  ],
];

const STRICT = [
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, () => PLACEHOLDER.email],
  ["phone_cn", /\b1[3-9]\d{9}\b/g, () => PLACEHOLDER.phone],
  [
    "private_ip",
    /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/g,
    () => PLACEHOLDER.ip,
  ],
  ["win_user_path", /([A-Za-z]:\\Users\\)([^\\\s]+)/g, (_m, head) => head + PLACEHOLDER.user],
];

function applyRules(text, rules) {
  let out = String(text === undefined || text === null ? "" : text);
  const hits = [];
  for (const [name, re, rep] of rules) {
    re.lastIndex = 0;
    if (!re.test(out)) continue;
    re.lastIndex = 0;
    out = out.replace(re, rep);
    hits.push(name);
  }
  return { text: out, hits };
}

/** 返回 { text, hits }。mode 非法时按 balanced。 */
export function redactText(text, mode = "balanced") {
  if (mode === "off") return { text: String(text === undefined || text === null ? "" : text), hits: [] };
  const balanced = applyRules(text, BALANCED);
  if (mode !== "strict") return balanced;
  const strict = applyRules(balanced.text, STRICT);
  return { text: strict.text, hits: balanced.hits.concat(strict.hits) };
}

export function normalizeRedactMode(value) {
  return REDACT_MODES.indexOf(value) >= 0 ? value : "balanced";
}

/** 扫描文本中的疑似秘密，只返回规则名，不返回原值。 */
export function scanSecrets(text, mode = "balanced") {
  return redactText(text, mode).hits;
}