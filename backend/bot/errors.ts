export type BotErrorCode =
  | "network"
  | "auth_expired"
  | "context_expired"
  | "protocol"
  | "config";

export class BotError extends Error {
  readonly code: BotErrorCode;
  constructor(code: BotErrorCode, message: string) {
    super(message);
    this.name = "BotError";
    this.code = code;
  }

  static network(message: string): BotError {
    return new BotError("network", `网络请求失败: ${message}`);
  }

  static authExpired(): BotError {
    return new BotError("auth_expired", "微信登录凭证已过期，请重新扫码绑定");
  }

  static contextExpired(): BotError {
    return new BotError(
      "context_expired",
      "会话回复令牌(context_token)已过期，请在微信发送任意消息或 /last 重新获取结果",
    );
  }

  static protocol(message: string): BotError {
    return new BotError("protocol", `协议响应异常: ${message}`);
  }

  static config(message: string): BotError {
    return new BotError("config", `配置无效: ${message}`);
  }
}
