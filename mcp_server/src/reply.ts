export interface TextContent {
  type: "text";
  text: string;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type ToolContentBlock = TextContent | ImageContent;

export interface ToolCallResult {
  [key: string]: unknown;
  content: ToolContentBlock[];
  isError?: boolean;
}

export interface AppInfo {
  appId: string;
  name: string | null;
  entries?: string[];
}

function compactAppText(raw: string): string {
  return raw.toLowerCase().replace(/[\s._\-/]+/g, "");
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return true;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) {
      ni += 1;
    }
  }
  return ni === needle.length;
}

function scoreAppMatch(
  app: AppInfo,
  q: string,
  qCompact: string,
  tokens: string[],
): number | null {
  const nameFold = (app.name ?? "").toLowerCase().trim();
  const idFold = app.appId.toLowerCase().trim();
  const nameCompact = compactAppText(nameFold);
  const idCompact = compactAppText(idFold);

  if (nameFold === q || idFold === q) return 0;
  if (nameFold.startsWith(q) || idFold.startsWith(q)) return 1;
  if (nameFold.includes(q) || idFold.includes(q)) return 2;
  if (
    qCompact.length > 0 &&
    (nameCompact.includes(qCompact) || idCompact.includes(qCompact))
  ) {
    return 3;
  }
  if (tokens.length > 1) {
    const allTokensMatch = tokens.every((tok) => {
      const tokCompact = compactAppText(tok);
      return (
        nameFold.includes(tok) ||
        idFold.includes(tok) ||
        (tokCompact.length > 0 &&
          (nameCompact.includes(tokCompact) || idCompact.includes(tokCompact)))
      );
    });
    if (allTokensMatch) return 4;
  }
  if (qCompact.length >= 2) {
    const idSegments = idFold.split(/[._\-/]+/).filter(Boolean);
    const seqMatch =
      isOrderedSubsequence(qCompact, nameCompact) ||
      (qCompact.length >= 3 && isOrderedSubsequence(qCompact, idCompact)) ||
      idSegments.some((seg) => isOrderedSubsequence(qCompact, seg));
    if (seqMatch) return 5;
  }
  return null;
}

/**
 * Filter installed applications by a case-insensitive fuzzy query across
 * display name and application identifier, ranked by match tier then appId.
 */
export function filterAppsByQuery(apps: AppInfo[], rawQuery?: string): AppInfo[] {
  const q = rawQuery?.trim().toLowerCase() ?? "";
  if (!q) return apps;
  const qCompact = compactAppText(q);
  const tokens = q.split(/\s+/).filter(Boolean);

  const scored: Array<{ app: AppInfo; tier: number }> = [];
  for (const app of apps) {
    const tier = scoreAppMatch(app, q, qCompact, tokens);
    if (tier !== null) {
      scored.push({ app, tier });
    }
  }
  scored.sort((a, b) =>
    a.tier !== b.tier ? a.tier - b.tier : a.app.appId.localeCompare(b.app.appId),
  );
  return scored.map((entry) => entry.app);
}

export function okReply(text: string): ToolCallResult {
  return {
    content: [{ type: "text", text }],
  };
}

export function errorReply(message: string): ToolCallResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}
