// Pasos y entrenamientos de Majo, enviados por un Atajo de su iPhone.
// POST /majo solo guarda datos (con la clave MAJO_UPLOAD_KEY). Para leerlos hay que iniciar sesión en /mcp.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Env } from "./env";

type MajoEnv = Env & { MAJO_UPLOAD_KEY?: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TTL = { expirationTtl: 60 * 60 * 24 * 800 };
const DAY_MS = 86_400_000;

const reply = (status: number, message: string) => new Response(message, { status });

const validDate = (d: string) => DATE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

// El Atajo puede mandar "8532", 8532 o "8,532.0". Vacío significa "sin dato".
function steps(value: unknown): number | undefined {
  const text = String(value ?? "").replace(/[,\s]/g, "");
  if (!text) return undefined;
  const n = Math.round(Number(text));
  return Number.isFinite(n) && n >= 0 && n <= 100_000 ? n : undefined;
}

async function sameKey(a: string, b: string): Promise<boolean> {
  const hash = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([hash(a), hash(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

export async function handleMajoUpload(request: Request, env: MajoEnv): Promise<Response> {
  if (request.method !== "POST") return reply(405, "Solo POST");
  const key = env.MAJO_UPLOAD_KEY?.trim() ?? "";
  if (key.length < 20) return reply(503, "Falta el secreto MAJO_UPLOAD_KEY (20 caracteres o más)");
  if (!(await sameKey(request.headers.get("x-upload-key")?.trim() ?? "", key))) return reply(401, "Clave incorrecta");

  const raw = await request.text();
  if (raw.length > 2000) return reply(413, "Demasiado grande");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) ?? {};
  } catch {
    return reply(400, "El cuerpo debe ser JSON");
  }
  const date = String(body.date ?? "").slice(0, 10);
  if (!validDate(date)) return reply(400, "Falta date (AAAA-MM-DD)");

  const saved: string[] = [];
  for (const [value, day] of [[body.steps, date], [body.stepsYesterday, dayBefore(date)]] as const) {
    const n = steps(value);
    if (n === undefined) continue;
    await env.OAUTH_KV.put(`majo:steps:${day}`, String(n), TTL);
    saved.push(`${day}: ${n} pasos`);
  }
  const workout = String(body.workout ?? "").trim().slice(0, 40);
  if (workout) {
    await env.OAUTH_KV.put(`majo:workout:${date}`, workout, TTL);
    saved.push(`${date}: ${workout}`);
  }
  return saved.length ? reply(200, `Guardado. ${saved.join("; ")}`) : reply(400, "No llegó ningún dato");
}

export function registerMajo(server: McpServer, env: Env): void {
  const date = z.string().regex(DATE, "Use YYYY-MM-DD");
  server.registerTool(
    "get_majo",
    {
      description: "Majo's daily steps and recorded workout, as sent by her iPhone Shortcut. Up to 62 days.",
      inputSchema: { startDate: date, endDate: date },
      annotations: { readOnlyHint: true },
    },
    async ({ startDate, endDate }) => {
      const first = Date.parse(`${startDate}T00:00:00Z`);
      const last = Date.parse(`${endDate}T00:00:00Z`);
      if (!(last >= first) || last - first > 61 * DAY_MS) {
        return { content: [{ type: "text" as const, text: "Ask for 1 to 62 days." }], isError: true };
      }
      const days: { date: string; steps: number | null; workout: string | null }[] = [];
      for (let t = first; t <= last; t += DAY_MS) {
        const d = new Date(t).toISOString().slice(0, 10);
        const [s, w] = await Promise.all([env.OAUTH_KV.get(`majo:steps:${d}`), env.OAUTH_KV.get(`majo:workout:${d}`)]);
        if (s !== null || w !== null) days.push({ date: d, steps: s === null ? null : Number(s), workout: w });
      }
      return { content: [{ type: "text" as const, text: JSON.stringify({ days }) }] };
    },
  );
}
