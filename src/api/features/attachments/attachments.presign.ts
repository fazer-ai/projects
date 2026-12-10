// NOTE: fazer-ai/projects#210. AWS Signature V4 in the query string, for the upload URL only. Bun's own
// presign (`S3Client.presign`) signs `host` and nothing else (measured on 1.4.2: a PUT it signed for
// `image/png` took `text/html` and any length), so the URL it hands out lets whoever holds it store
// anything up to the bucket's own limit. Here the declared length, type and hash are signed headers,
// and the bucket refuses a request whose values differ (measured on MinIO: 403 for another type or
// length, 400 for other bytes of the same length). Path-style, like Bun's client, which is what R2's
// endpoint takes.

export interface PresignTarget {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

const encode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

function hmac(key: string | Uint8Array, data: string): Uint8Array {
  return new Uint8Array(
    new Bun.CryptoHasher("sha256", key).update(data).digest(),
  );
}

function amzDateOf(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

// NOTE: The general form, which the AWS example in the test pins: `headers` are signed besides
// `host`, with their names lowercased and values trimmed, and the payload is `UNSIGNED-PAYLOAD`.
export function signQueryUrl(input: {
  method: string;
  origin: string;
  path: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  expiresIn: number;
  headers: Record<string, string>;
  now: Date;
  // NOTE: fazer-ai/projects#677. Query parameters of the operation itself (`uploads`, `uploadId`,
  // `partNumber` of a multipart upload), signed with the rest.
  query?: Record<string, string>;
}): string {
  const host = new URL(input.origin).host;
  const amzDate = amzDateOf(input.now);
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const signed: Record<string, string> = { host };
  for (const [name, value] of Object.entries(input.headers)) {
    signed[name.toLowerCase()] = value.trim();
  }
  const names = Object.keys(signed).sort();
  const signedHeaders = names.join(";");
  const query = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${input.accessKeyId}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(input.expiresIn)],
    ["X-Amz-SignedHeaders", signedHeaders],
    ...Object.entries(input.query ?? {}),
  ]
    .map(([name, value]) => [encode(name as string), encode(value as string)])
    .sort(([a], [b]) => ((a as string) < (b as string) ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  const canonical = [
    input.method,
    input.path,
    query,
    names.map((name) => `${name}:${signed[name]}\n`).join(""),
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const toSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    new Bun.CryptoHasher("sha256").update(canonical).digest("hex"),
  ].join("\n");
  let key = hmac(`AWS4${input.secretAccessKey}`, day);
  key = hmac(key, input.region);
  key = hmac(key, "s3");
  key = hmac(key, "aws4_request");
  const signature = Buffer.from(hmac(key, toSign)).toString("hex");
  return `${input.origin}${input.path}?${query}&X-Amz-Signature=${signature}`;
}

export interface PresignedPut {
  url: string;
  // NOTE: What the uploader must send besides the body. `content-length` is signed too, but a
  // browser and `curl -T` both set it from the body, so it is not listed.
  headers: Record<string, string>;
  expiresAt: Date;
}

export function presignPut(
  target: PresignTarget,
  input: {
    key: string;
    contentType: string;
    size: number;
    sha256Base64?: string | null;
    expiresIn: number;
    now: Date;
  },
): PresignedPut {
  const endpoint = new URL(target.endpoint);
  const base = endpoint.pathname.replace(/\/+$/, "");
  const path = `${base}/${encode(target.bucket)}/${input.key.split("/").map(encode).join("/")}`;
  const headers: Record<string, string> = { "content-type": input.contentType };
  if (input.sha256Base64) headers["x-amz-checksum-sha256"] = input.sha256Base64;
  const url = signQueryUrl({
    method: "PUT",
    origin: endpoint.origin,
    path,
    region: target.region,
    accessKeyId: target.accessKeyId,
    secretAccessKey: target.secretAccessKey,
    expiresIn: input.expiresIn,
    headers: { ...headers, "content-length": String(input.size) },
    now: input.now,
  });
  return {
    url,
    headers,
    expiresAt: new Date(input.now.getTime() + input.expiresIn * 1000),
  };
}
