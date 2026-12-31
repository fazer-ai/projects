import {
  type RequestOrigin,
  requestOriginBlocks,
} from "@/api/features/auth/request-origin";
import { translate } from "@/api/lib/i18n";
import { type RenderedEmail, renderEmail } from "@/api/lib/mail/layout";
import config from "@/config";

// NOTE: the auth feature's messages. Literal keys only, so `bun i18n:extract`
// finds every one of them; the copy lives in src/api/locales/*.json.

// NOTE: the code leads the subject on purpose. The point of a code over a
// link is that people read mail on the phone and reset on the computer, and a
// subject that starts with the code can be read straight off the notification.
export function passwordResetCodeEmail(params: {
  email: string;
  code: string;
  minutes: number;
  origin: RequestOrigin | null;
}): RenderedEmail {
  const values = {
    appName: config.appName,
    email: params.email,
    code: params.code,
    minutes: params.minutes,
  };
  return renderEmail({
    kind: "security",
    subject: translate(
      "email.passwordReset.subject",
      "{{code}} is your password reset code",
      values,
    ),
    preheader: translate(
      "email.passwordReset.preheader",
      "Enter this code to choose a new password. It expires in {{minutes}} minutes.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate("email.passwordReset.heading", "Reset your password"),
      },
      {
        type: "paragraph",
        text: translate(
          "email.passwordReset.body",
          "Enter this code on the password reset screen to choose a new password for {{email}}:",
          values,
        ),
      },
      { type: "code", text: params.code },
      {
        type: "note",
        text: translate(
          "email.passwordReset.expiry",
          "This code expires in {{minutes}} minutes and can only be used once. Never share it with anyone.",
          values,
        ),
      },
      ...requestOriginBlocks(params.origin),
      {
        type: "note",
        text: translate(
          "email.passwordReset.ignore",
          "If you didn't request this code, ignore this email. Your password stays the same.",
        ),
      },
    ],
    footer: translate(
      "email.passwordReset.footer",
      "You received this email because someone requested a password reset for your {{appName}} account.",
      values,
    ),
  });
}

export function passwordChangedEmail(params: {
  email: string;
  resetUrl: string;
  origin: RequestOrigin | null;
}): RenderedEmail {
  const values = { appName: config.appName, email: params.email };
  return renderEmail({
    kind: "security",
    subject: translate(
      "email.passwordChanged.subject",
      "Your {{appName}} password has changed",
      values,
    ),
    preheader: translate(
      "email.passwordChanged.preheader",
      "If this wasn't you, reset your password now.",
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.passwordChanged.heading",
          "Your password has changed",
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.passwordChanged.body",
          "The password for {{email}} was just changed, and every other session was signed out. If you made this change, you don't need to do anything else.",
          values,
        ),
      },
      ...requestOriginBlocks(params.origin),
      {
        type: "paragraph",
        text: translate(
          "email.passwordChanged.notYou",
          "If you didn't make this change, reset your password now:",
        ),
      },
      {
        type: "button",
        label: translate("email.passwordChanged.action", "Reset password"),
        url: params.resetUrl,
      },
    ],
    footer: translate(
      "email.passwordChanged.footer",
      "You received this email because the password for your {{appName}} account changed.",
      values,
    ),
  });
}

// NOTE: same shape as the reset code, for the same reason: the code leads the
// subject so it can be read off the phone's notification.
export function signupCodeEmail(params: {
  email: string;
  code: string;
  minutes: number;
  origin: RequestOrigin | null;
}): RenderedEmail {
  const values = {
    appName: config.appName,
    email: params.email,
    code: params.code,
    minutes: params.minutes,
  };
  return renderEmail({
    kind: "code",
    subject: translate(
      "email.signupCode.subject",
      "{{code}} is your {{appName}} sign-up code",
      values,
    ),
    preheader: translate(
      "email.signupCode.preheader",
      "Enter this code to finish creating your account. It expires in {{minutes}} minutes.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate("email.signupCode.heading", "Confirm your email"),
      },
      {
        type: "paragraph",
        text: translate(
          "email.signupCode.body",
          "Enter this code on the sign-up screen to create your {{appName}} account for {{email}}:",
          values,
        ),
      },
      { type: "code", text: params.code },
      {
        type: "note",
        text: translate(
          "email.signupCode.expiry",
          "This code expires in {{minutes}} minutes and can only be used once. Never share it with anyone.",
          values,
        ),
      },
      ...requestOriginBlocks(params.origin),
      {
        type: "note",
        text: translate(
          "email.signupCode.ignore",
          "If you didn't try to sign up, ignore this email. No account is created without this code.",
        ),
      },
    ],
    footer: translate(
      "email.signupCode.footer",
      "You received this email because someone started a sign-up for {{email}} on {{appName}}.",
      values,
    ),
  });
}

// NOTE: fazer-ai/projects#1028, behind EMAIL_CODE_LOGIN_ENABLED since #1032. The code that signs an existing
// account in (POST /auth/code).
export function signInCodeEmail(params: {
  email: string;
  code: string;
  minutes: number;
  origin: RequestOrigin | null;
}): RenderedEmail {
  const values = {
    appName: config.appName,
    email: params.email,
    code: params.code,
    minutes: params.minutes,
  };
  return renderEmail({
    kind: "code",
    subject: translate(
      "email.signInCode.subject",
      "{{code}} is your {{appName}} sign-in code",
      values,
    ),
    preheader: translate(
      "email.signInCode.preheader",
      "Enter this code to sign in. It expires in {{minutes}} minutes.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate("email.signInCode.heading", "Your sign-in code"),
      },
      {
        type: "paragraph",
        text: translate(
          "email.signInCode.body",
          "Enter this code on the sign-in screen to sign in to {{appName}} as {{email}}:",
          values,
        ),
      },
      { type: "code", text: params.code },
      {
        type: "note",
        text: translate(
          "email.signInCode.expiry",
          "This code expires in {{minutes}} minutes and can only be used once. Never share it with anyone.",
          values,
        ),
      },
      ...requestOriginBlocks(params.origin),
      {
        type: "note",
        text: translate(
          "email.signInCode.ignore",
          "If you didn't try to sign in, ignore this email. Nobody gets in without this code.",
        ),
      },
    ],
    footer: translate(
      "email.signInCode.footer",
      "You received this email because someone asked for a sign-in code for {{email}} on {{appName}}.",
      values,
    ),
  });
}

// NOTE: sent instead of a code when the address already has an account. The
// sign-up screen answers the same either way, so only the owner of the inbox
// learns that the account exists.
export function signupAccountExistsEmail(params: {
  email: string;
  loginUrl: string;
  resetUrl: string;
  origin: RequestOrigin | null;
}): RenderedEmail {
  const values = { appName: config.appName, email: params.email };
  return renderEmail({
    kind: "account",
    subject: translate(
      "email.signupExists.subject",
      "Someone tried to sign up on {{appName}} with your email",
      values,
    ),
    preheader: translate(
      "email.signupExists.preheader",
      "Someone tried to create an account with this email. If this wasn't you, you don't need to do anything.",
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.signupExists.heading",
          "Sign-up attempt with your email",
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.signupExists.body",
          "Someone tried to create an account on {{appName}} with {{email}}. No account was created, because this address already has one.",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.signupExists.notYou",
          "If this wasn't you, you don't need to do anything. Nothing changed on your account.",
        ),
      },
      ...requestOriginBlocks(params.origin),
      {
        type: "paragraph",
        text: translate(
          "email.signupExists.you",
          "If this was you, log in with the account you already have.",
        ),
      },
      {
        type: "button",
        label: translate("email.signupExists.action", "Go to login"),
        url: params.loginUrl,
      },
      {
        type: "note",
        text: translate(
          "email.signupExists.reset",
          "Forgot your password? Reset it at {{resetUrl}}",
          { resetUrl: params.resetUrl },
        ),
      },
    ],
  });
}
