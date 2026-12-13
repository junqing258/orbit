import crypto from "node:crypto";
import * as QRCode from "qrcode";

import type {
  InboundBotMessage,
  QrCodeStartPayload,
  QrPollStatus,
  WeChatCredentials,
} from "../types";
import { BotError } from "./errors";
import { splitForWechat, DEFAULT_WECHAT_CHUNK_CHARS } from "./formatter";

export const DEFAULT_WECHAT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
const APP_VERSION = "0.0.1";

export interface UpdatesBatch {
  messages: InboundBotMessage[];
  nextCursor: string;
  longpollingTimeoutMs: number;
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : DEFAULT_WECHAT_ILINK_BASE_URL;
}

function generateWechatUin(): string {
  const uuid = crypto.randomUUID().replace(/-/g, "");
  const firstWord = Number.parseInt(uuid.slice(0, 8), 16);
  return Buffer.from(String(firstWord), "utf8").toString("base64");
}

export class WeChatILinkClient {
  async renderQrSvg(content: string): Promise<string> {
    try {
      return await QRCode.toString(content, {
        type: "svg",
        width: 220,
        margin: 4,
        color: { dark: "#111111", light: "#ffffff" },
      });
    } catch (error) {
      throw BotError.protocol(`生成二维码失败: ${String(error)}`);
    }
  }

  async requestQrCode(
    baseUrl: string,
    channelId: string,
  ): Promise<QrCodeStartPayload> {
    const base = normalizeBaseUrl(baseUrl);
    let response: Response;
    try {
      response = await fetch(
        `${base}/ilink/bot/get_bot_qrcode?bot_type=3`,
        {
          headers: { "iLink-App-ClientVersion": "1" },
          signal: AbortSignal.timeout(20_000),
        },
      );
    } catch (error) {
      throw BotError.network(String(error));
    }
    if (!response.ok) {
      throw BotError.network(`获取微信二维码失败 (HTTP ${response.status})`);
    }
    let body: Record<string, unknown>;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch (error) {
      throw BotError.protocol(`解析二维码响应失败: ${String(error)}`);
    }
    const qrcode = body.qrcode;
    if (typeof qrcode !== "string" || qrcode.length === 0) {
      throw BotError.protocol("微信接口未返回 qrcode 字段");
    }
    const rawUrl = body.qrcode_img_content ?? body.qrcode_url;
    const qrcodeUrl =
      typeof rawUrl === "string" && rawUrl.length > 0 ? rawUrl : qrcode;
    const qrSvg = await this.renderQrSvg(qrcodeUrl);
    return {
      loginSessionId: crypto.randomUUID(),
      channelId,
      qrcode,
      qrcodeUrl,
      qrSvg,
    };
  }

  async pollQrStatus(baseUrl: string, qrcode: string): Promise<QrPollStatus> {
    const base = normalizeBaseUrl(baseUrl);
    let response: Response;
    try {
      response = await fetch(
        `${base}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
        {
          headers: { "iLink-App-ClientVersion": "1" },
          signal: AbortSignal.timeout(45_000),
        },
      );
    } catch (error) {
      throw BotError.network(String(error));
    }
    if (!response.ok) {
      throw BotError.network(`轮询微信扫码状态失败 (HTTP ${response.status})`);
    }
    let body: Record<string, unknown>;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch (error) {
      throw BotError.protocol(`解析扫码状态失败: ${String(error)}`);
    }
    const status =
      typeof body.status === "string" ? body.status.toLowerCase() : "wait";
    switch (status) {
      case "wait":
        return {
          phase: "wait",
          message: "请使用手机微信扫描二维码",
          credentials: null,
        };
      case "scaned":
      case "scanned":
        return {
          phase: "scanned",
          message: "已扫码，请在手机微信上点击确认登录",
          credentials: null,
        };
      case "expired":
        return {
          phase: "expired",
          message: "二维码已过期，请点击刷新重新扫码",
          credentials: null,
        };
      case "confirmed": {
        const botToken = body.bot_token;
        if (typeof botToken !== "string" || !botToken) {
          throw BotError.protocol("扫码确认成功但缺少 bot_token");
        }
        const ilinkBotId =
          typeof body.ilink_bot_id === "string" ? body.ilink_bot_id : "";
        const ilinkUserId =
          typeof body.ilink_user_id === "string" ? body.ilink_user_id : "";
        const rawBase = body.baseurl ?? body.base_url;
        const resolvedBase =
          typeof rawBase === "string" && rawBase.trim().length > 0
            ? normalizeBaseUrl(rawBase)
            : base;
        return {
          phase: "confirmed",
          message: "微信 Bot 绑定成功",
          credentials: {
            botToken,
            ilinkBotId,
            ilinkUserId,
            baseUrl: resolvedBase,
          } satisfies WeChatCredentials,
        };
      }
      default:
        return {
          phase: "error",
          message: `未知扫码状态: ${status}`,
          credentials: null,
        };
    }
  }

  async getUpdates(
    baseUrl: string,
    botToken: string,
    cursor: string,
    channelId: string,
  ): Promise<UpdatesBatch> {
    const base = normalizeBaseUrl(baseUrl);
    let response: Response;
    try {
      response = await fetch(`${base}/ilink/bot/getupdates`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          AuthorizationType: "ilink_bot_token",
          Authorization: `Bearer ${botToken}`,
          "X-WECHAT-UIN": generateWechatUin(),
          "iLink-App-ClientVersion": "1",
        },
        body: JSON.stringify({
          get_updates_buf: cursor,
          base_info: {
            channel_version: APP_VERSION,
            bot_agent: "Orbit",
          },
        }),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (error) {
      // Normal idle long-poll timeout: return an empty batch and poll again.
      if (
        (error instanceof Error && error.name === "TimeoutError") ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        return {
          messages: [],
          nextCursor: cursor,
          longpollingTimeoutMs: 35_000,
        };
      }
      throw BotError.network(String(error));
    }
    if (response.status === 401 || response.status === 403) throw BotError.authExpired();
    if (!response.ok) {
      throw BotError.network(`拉取微信消息失败 (HTTP ${response.status})`);
    }
    let body: Record<string, unknown>;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch (error) {
      throw BotError.protocol(`解析 getupdates 响应失败: ${String(error)}`);
    }
    const errcode =
      typeof body.errcode === "number"
        ? body.errcode
        : typeof body.ret === "number"
          ? body.ret
          : 0;
    if (errcode === -14) throw BotError.authExpired();
    if (errcode !== 0) {
      const errmsg =
        typeof body.errmsg === "string" ? body.errmsg : "unknown error";
      throw BotError.protocol(`getupdates 返回错误 (${errcode}): ${errmsg}`);
    }
    const nextCursor =
      typeof body.get_updates_buf === "string" && body.get_updates_buf.length > 0
        ? body.get_updates_buf
        : cursor;
    const longpollingTimeoutMs =
      typeof body.longpolling_timeout_ms === "number"
        ? body.longpolling_timeout_ms
        : 35_000;
    const messages: InboundBotMessage[] = [];
    if (Array.isArray(body.msgs)) {
      for (const item of body.msgs) {
        const parsed = parseInboundMsg(channelId, item);
        if (parsed) messages.push(parsed);
      }
    }
    return { messages, nextCursor, longpollingTimeoutMs };
  }

  async sendTextMessage(
    baseUrl: string,
    botToken: string,
    toUserId: string,
    contextToken: string | null,
    text: string,
  ): Promise<void> {
    const base = normalizeBaseUrl(baseUrl);
    const chunks = splitForWechat(text, DEFAULT_WECHAT_CHUNK_CHARS);
    for (let index = 0; index < chunks.length; index += 1) {
      if (index > 0) await new Promise((resolve) => setTimeout(resolve, 250));
      const chunk = chunks[index];
      const clientId = `orbit-bot-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
      const messageObject: Record<string, unknown> = {
        from_user_id: "",
        to_user_id: toUserId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text: chunk } }],
      };
      if (contextToken && contextToken.trim().length > 0) {
        messageObject.context_token = contextToken;
      }
      let response: Response;
      try {
        response = await fetch(`${base}/ilink/bot/sendmessage`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            AuthorizationType: "ilink_bot_token",
            Authorization: `Bearer ${botToken}`,
            "X-WECHAT-UIN": generateWechatUin(),
            "iLink-App-ClientVersion": "1",
          },
          body: JSON.stringify({
            msg: messageObject,
            base_info: {
              channel_version: APP_VERSION,
              bot_agent: "Orbit",
            },
          }),
          signal: AbortSignal.timeout(20_000),
        });
      } catch (error) {
        throw BotError.network(String(error));
      }
      if (response.status === 401 || response.status === 403) throw BotError.authExpired();
      if (!response.ok) {
        throw BotError.network(`发送微信消息失败 (HTTP ${response.status})`);
      }
      let raw = "";
      try {
        raw = await response.text();
      } catch (error) {
        throw BotError.network(String(error));
      }
      if (raw.trim().length === 0) continue;
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      const code =
        typeof body.errcode === "number"
          ? body.errcode
          : typeof body.ret === "number"
            ? body.ret
            : 0;
      if (code === -14) throw BotError.authExpired();
      if (code === -2) throw BotError.contextExpired();
      if (code !== 0) {
        const errmsg =
          typeof body.errmsg === "string" ? body.errmsg : "unknown error";
        throw BotError.protocol(`sendmessage 返回错误 (${code}): ${errmsg}`);
      }
    }
  }
}

function parseInboundMsg(
  channelId: string,
  item: unknown,
): InboundBotMessage | null {
  if (!item || typeof item !== "object") return null;
  const object = item as Record<string, unknown>;
  if (object.message_type === 2) return null;
  const peerId =
    typeof object.from_user_id === "string"
      ? object.from_user_id.trim()
      : "";
  if (!peerId) return null;
  const text = extractInboundText(object);
  if (!text || !text.trim()) return null;
  const rawId = object.message_id ?? object.msg_id ?? object.seq;
  const externalMsgId =
    typeof rawId === "string"
      ? rawId
      : typeof rawId === "number"
        ? String(rawId)
        : null;
  const contextToken =
    typeof object.context_token === "string" &&
    object.context_token.trim().length > 0
      ? object.context_token
      : null;
  const createdAt =
    typeof object.create_time_ms === "number"
      ? object.create_time_ms
      : typeof object.create_time === "number"
        ? object.create_time < 10_000_000_000
          ? object.create_time * 1000
          : object.create_time
        : Date.now();
  return {
    channelId,
    externalMsgId,
    peerId,
    text: text.trim(),
    contextToken,
    createdAt,
  };
}

function extractInboundText(item: Record<string, unknown>): string | null {
  if (Array.isArray(item.item_list)) {
    const collected: string[] = [];
    for (const entry of item.item_list) {
      if (!entry || typeof entry !== "object") continue;
      const entryObject = entry as Record<string, unknown>;
      const entryType =
        typeof entryObject.type === "number" ? entryObject.type : 0;
      if (entryType === 1) {
        const textItem = entryObject.text_item;
        if (textItem && typeof textItem === "object") {
          const value = (textItem as Record<string, unknown>).text;
          if (typeof value === "string" && value.trim()) collected.push(value);
        }
      } else if (entryType === 3) {
        const voiceItem = entryObject.voice_item;
        if (voiceItem && typeof voiceItem === "object") {
          const value = (voiceItem as Record<string, unknown>).text;
          if (typeof value === "string" && value.trim()) collected.push(value);
        }
      }
    }
    if (collected.length > 0) return collected.join("\n");
  }
  const raw = item.content ?? item.text;
  return typeof raw === "string" ? raw : null;
}

export function baseUrlOf(value: string): string {
  return normalizeBaseUrl(value);
}

export { DEFAULT_WECHAT_ILINK_BASE_URL as DEFAULT_BASE_URL };
