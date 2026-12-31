import { isIP } from "node:net";
import { accessAddress } from "@/api/features/core/access-records/access-records";
import { requestLocale, translate } from "@/api/lib/i18n";
import type { EmailBlock } from "@/api/lib/mail/layout";
import { deviceFromUserAgent } from "@/api/lib/user-agent";
import config from "@/config";

// NOTE: fazer-ai/projects#1665 (docs/email.md, "What the mail says about the request"). What an authentication mail tells its
// reader about the request behind it. The browser and the system are names of our own list and the address is
// one the resolver parsed, so nothing the request wrote reaches the mail as text.
export interface RequestOrigin {
  at: Date;
  ip: string | null;
  browser: string | null;
  os: string | null;
}

export function requestOrigin(
  request: Request,
  server: unknown,
): RequestOrigin {
  const { ip } = accessAddress(request, server);
  return {
    at: new Date(),
    ip: isIP(ip) ? ip : null,
    ...deviceFromUserAgent(request.headers.get("user-agent")),
  };
}

function formatInstant(at: Date): string {
  return new Intl.DateTimeFormat(requestLocale(), {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: config.defaultTimeZone,
    timeZoneName: "short",
  }).format(at);
}

/** The block, or none without an origin. A part that is unknown has no line. */
export function requestOriginBlocks(
  origin: RequestOrigin | null,
): EmailBlock[] {
  if (!origin) return [];
  const device = [origin.browser, origin.os].filter(Boolean).join(", ");
  return [
    {
      type: "details",
      title: translate("email.requestOrigin.title", "About this request"),
      rows: [
        {
          label: translate("email.requestOrigin.when", "When"),
          value: formatInstant(origin.at),
        },
        ...(device
          ? [
              {
                label: translate("email.requestOrigin.device", "Device"),
                value: device,
              },
            ]
          : []),
        ...(origin.ip
          ? [
              {
                label: translate("email.requestOrigin.ip", "IP address"),
                value: origin.ip,
              },
            ]
          : []),
      ],
    },
  ];
}
