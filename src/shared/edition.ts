// NOTE: which edition this tree is: the Free edition. The value is fixed in the source, so it cannot
// be misconfigured at deploy and is the same in the server and in the bundle. It is read for display
// (the About page, `/api/health`, `/auth/me`); never for authorization, since a feature's absence
// is its code's absence.
export type Edition = "saas" | "pro" | "free";

export const EDITION: Edition = "free";

// NOTE: where the Free's upgrade call to action leads: the page that explains the Pro and the Cloud.
export const PRO_INFO_URL = "https://fazer.ai/projects";

// NOTE: where the operator's new-version notice reads the latest version when UPDATE_CHECK_URL is not
// in the environment (fazer-ai/projects#951, docs/self-hosting.md). Empty in the Cloud, which updates
// its own servers and asks nothing; each self-hosted edition's replacement names its own source on
// the hub, so an install nobody configured still hears of a release. `UPDATE_CHECK_URL=` turns it off.
export const UPDATE_CHECK_DEFAULT_URL =
  "https://app.fazer.ai/api/latest-version?instance_type=projects&edition=free";
