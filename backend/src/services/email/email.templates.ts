import { env } from "../../config/env";
import {
  SendPasswordChangedEmailParams,
  SendPasswordResetEmailParams,
  SendVerificationEmailParams,
} from "./email.types";

export interface RenderedEmailMessage {
  subject: string;
  html: string;
  text: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeFrontendBaseUrl(frontendUrl: string = env.frontendUrl): string {
  return frontendUrl.trim().replace(/\/+$/, "");
}

/**
 * Builds a frontend email verification URL carrying the raw token in the URL fragment (`#token=...`)
 * so browsers never transmit the secret token in HTTP `Referer` headers or server access logs.
 */
export function buildEmailVerificationUrl(
  rawToken: string,
  frontendUrl: string = env.frontendUrl
): string {
  const base = normalizeFrontendBaseUrl(frontendUrl);
  return `${base}/verify-email#token=${encodeURIComponent(rawToken)}`;
}

/**
 * Builds a frontend password reset URL carrying the raw token in the URL fragment (`#token=...`)
 * so browsers never transmit the secret token in HTTP `Referer` headers or server access logs.
 */
export function buildPasswordResetUrl(
  rawToken: string,
  frontendUrl: string = env.frontendUrl
): string {
  const base = normalizeFrontendBaseUrl(frontendUrl);
  return `${base}/reset-password#token=${encodeURIComponent(rawToken)}`;
}

// Brand tokens (mirrors the website): charcoal ink, DSH orange, porcelain background.
const BRAND = {
  charcoal: "#1d1d1f",
  orange: "#ff6115",
  porcelain: "#fffcf4",
  muted: "#5f6368",
  line: "#ece6da",
} as const;

interface LayoutParams {
  subject: string;
  preheader: string;
  heading: string;
  /** Paragraphs of plain text; escaped before rendering. */
  intro: string[];
  action?: { label: string; url: string };
  /** Small print under the button, e.g. expiry and single-use notes. */
  details: string[];
  securityNotice: string;
}

function minutesLabel(minutes: number): string {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} minutes`;
}

/**
 * Shared table-based layout (works in Gmail, Outlook and Apple Mail): inline styles only, system fonts,
 * a bulletproof button and the raw link as a fallback for clients that block buttons.
 */
function renderLayout(params: LayoutParams): string {
  const p = (text: string, style: string) => `<p style="margin:0 0 16px 0;${style}">${escapeHtml(text)}</p>`;
  const action = params.action
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px 0;"><tr><td style="border-radius:10px;background:${BRAND.orange};">
        <a href="${escapeHtml(params.action.url)}" style="display:inline-block;padding:14px 26px;font-size:15px;font-weight:600;color:${BRAND.charcoal};text-decoration:none;border-radius:10px;">${escapeHtml(params.action.label)}</a>
      </td></tr></table>
      <p style="margin:0 0 6px 0;font-size:13px;color:${BRAND.muted};">If the button doesn’t work, copy this link into your browser:</p>
      <p style="margin:0 0 24px 0;font-size:13px;word-break:break-all;"><a href="${escapeHtml(params.action.url)}" style="color:#c2410c;">${escapeHtml(params.action.url)}</a></p>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${escapeHtml(params.subject)}</title></head>
<body style="margin:0;padding:0;background:${BRAND.porcelain};">
  <span style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(params.preheader)}</span>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.porcelain};">
    <tr><td align="center" style="padding:32px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:${BRAND.charcoal};">
        <tr><td style="padding:0 0 20px 0;font-size:15px;font-weight:700;letter-spacing:.16em;">DSH<span style="color:${BRAND.orange};">.</span>
          <span style="display:block;margin-top:2px;font-size:10px;font-weight:600;letter-spacing:.14em;color:${BRAND.muted};">DIGITAL SERVICES HUB</span></td></tr>
        <tr><td style="padding:32px;background:#ffffff;border:1px solid ${BRAND.line};border-top:4px solid ${BRAND.orange};border-radius:12px;">
          <h1 style="margin:0 0 18px 0;font-size:22px;line-height:1.3;font-weight:700;">${escapeHtml(params.heading)}</h1>
          ${params.intro.map((t) => p(t, "font-size:15px;line-height:1.65;")).join("\n          ")}
          ${action}
          ${params.details.map((t) => p(t, `font-size:14px;line-height:1.6;color:${BRAND.muted};`)).join("\n          ")}
          <p style="margin:8px 0 0 0;padding-top:16px;border-top:1px solid ${BRAND.line};font-size:13px;line-height:1.6;color:${BRAND.muted};">${escapeHtml(params.securityNotice)}</p>
        </td></tr>
        <tr><td style="padding:18px 4px 0 4px;font-size:12px;line-height:1.6;color:${BRAND.muted};">This is an automated security email from Digital Services Hub. Please don’t reply to it.</td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function renderText(params: LayoutParams): string {
  return [
    "Digital Services Hub (DSH)",
    "",
    params.heading,
    "",
    ...params.intro.flatMap((t) => [t, ""]),
    ...(params.action ? [`${params.action.label}:`, params.action.url, ""] : []),
    ...params.details.flatMap((t) => [t, ""]),
    params.securityNotice,
  ].join("\n");
}

function render(params: LayoutParams): RenderedEmailMessage {
  return { subject: params.subject, html: renderLayout(params), text: renderText(params) };
}

/**
 * Account verification email. Contains only the fragment verification link (never a password).
 */
export function renderVerificationEmailTemplate(
  params: SendVerificationEmailParams
): RenderedEmailMessage {
  const expiry = minutesLabel(params.expiresInMinutes);
  return render({
    subject: "Verify your email address — Digital Services Hub",
    preheader: `Confirm your email to finish creating your DSH account. The link expires in ${expiry}.`,
    heading: "Confirm your email address",
    intro: [
      `Hi ${params.firstName},`,
      "Thanks for creating a Digital Services Hub account. Please confirm this is your email address so you can sign in.",
    ],
    action: { label: "Verify my email", url: params.verificationUrl },
    details: [`This link expires in ${expiry} and can only be used once. If it has expired, you can request a new one from the sign-in page.`],
    securityNotice: "If you didn’t create a DSH account, you can ignore this email. No account will be activated without this confirmation.",
  });
}

/**
 * Password reset email. Contains only the fragment reset link; never old or new passwords.
 */
export function renderPasswordResetEmailTemplate(
  params: SendPasswordResetEmailParams
): RenderedEmailMessage {
  const expiry = minutesLabel(params.expiresInMinutes);
  return render({
    subject: "Reset your password — Digital Services Hub",
    preheader: `Use this link to choose a new DSH password. It expires in ${expiry}.`,
    heading: "Reset your password",
    intro: [
      `Hi ${params.firstName},`,
      "We received a request to reset the password for your Digital Services Hub account. Choose a new password using the button below.",
    ],
    action: { label: "Choose a new password", url: params.resetUrl },
    details: [
      `This link expires in ${expiry} and can only be used once.`,
      "Resetting your password signs you out on all your devices.",
    ],
    securityNotice: "If you didn’t ask to reset your password, ignore this email. Your password won’t change unless you use this link.",
  });
}

/**
 * Security notification sent after a password has been changed through the reset flow.
 */
export function renderPasswordChangedEmailTemplate(
  params: SendPasswordChangedEmailParams
): RenderedEmailMessage {
  return render({
    subject: "Your password was changed — Digital Services Hub",
    preheader: "Your DSH password was just changed and other devices were signed out.",
    heading: "Your password was changed",
    intro: [
      `Hi ${params.firstName},`,
      "The password for your Digital Services Hub account was just changed. For your security, you’ve been signed out on all your devices.",
    ],
    details: [],
    securityNotice: "If you didn’t make this change, reset your password straight away from the sign-in page and contact DSH on WhatsApp.",
  });
}
