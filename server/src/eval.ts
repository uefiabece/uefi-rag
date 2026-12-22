import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { answer, parseCitations, prepareAnswer, SYSTEM_PROMPT, type Source } from "./answer.js";
import { ROOT, settings } from "./config.js";
import { costUsd, formatUsd, priceFor, sumCost } from "./cost.js";
import { getDb } from "./db.js";
import { collectBatch, getGenerator, submitBatch, type ChatTurn, type GenerationOptions, type GenerationResult } from "./generate.js";
import { DEFAULT_LEXICAL_WEIGHT, search } from "./retrieve.js";

export interface EvalItem {
  id: string;
  conjunto: "publico" | "privado";
  tipo: string;
  pergunta: string;
  /** Prefixos de docId: o item acerta a recuperação se algum trecho vier de um desses documentos. */
  fontes: string[];
  /** Cada grupo precisa aparecer na resposta; dentro do grupo, qualquer alternativa vale. */
  fatos: string[][];
  nota?: string;
}

const MODES = ["hybrid", "vector", "lexical"] as const;
const K = 8;

const ABSTAIN =
  /n[aã]o (encontrei|h[aá] (informa|men[cç]|dado|registro)|consta|aparece|traz|trazem|cont[eé]m|informa|menciona|mencionam|est[aá] (nas|no|entre)|foi poss[ií]vel|tenho|disp[oõ]e)|nenhuma (das fontes|fonte)|as fontes (fornecidas |dispon[ií]veis )?n[aã]o|acervo n[aã]o|fora do (escopo|acervo)/i;

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, "");

export function factsFound(text: string, groups: string[][]): boolean[] {
  const t = norm(text);
  return groups.map((alts) => alts.some((a) => t.includes(norm(a))));
}

export function abstained(text: string): boolean {
  return ABSTAIN.test(text);
}

function firstRelevantRank(docIds: string[], expected: string[]): number | null {
  const i = docIds.findIndex((id) => expected.some((e) => id.startsWith(e)));
  return i >= 0 ? i + 1 : null;
}

interface RetrievalMetrics {
  hit1: number;
  hit3: number;
  hit8: number;
  mrr: number;
  n: number;
}

function summarizeRetrieval(ranks: (number | null)[]): RetrievalMetrics {
  const n = ranks.length || 1;
  const within = (k: number) => ranks.filter((r) => r !== null && r <= k).length / n;
  return {
    hit1: within(1),
    hit3: within(3),
    hit8: within(K),
    mrr: ranks.reduce<number>((s, r) => s + (r ? 1 / r : 0), 0) / n,
    n: ranks.length,
  };
}

export interface EvalOptions {
  set: "publico" | "privado" | "todos";
  limit?: number;
  answers: boolean;
  label?: string;
  log?: (line: string) => void;
  /** Trechos entregues ao gerador. A recuperação continua medida até K = 8, para comparar rodadas. */
  k?: number;
  generator?: { provider?: string; model?: string } & GenerationOptions;
  /** Gera pela Message Batches API (metade do preço, sem streaming nem latência). Só Anthropic. */
  batch?: boolean;
  /** Retoma um lote já enviado, pelo id salvo em data/eval-lotes/. */
  resume?: string;
  /** Teto de gasto da rodada em USD. Em lote, a rodada nem é enviada se a estimativa passar dele. */
  maxUsd?: number;
}

/** Saída média presumida para estimar um lote antes de enviá-lo; o pior caso usa max_tokens. */
const OUTPUT_GUESS = 1500;
const BATCH_DISCOUNT = 0.5;
const PENDING_DIR = path.join(ROOT, "data", "eval-lotes");

interface Prepared {
  sources: Source[];
  messages: ChatTurn[];
}

interface Generated {
  text: string;
  sources: Source[];
  citations: { valid: number[]; invalid: number[] };
  latencyMs: number | null;
  usage: GenerationResult["usage"];
  model: string;
  stopReason: string | null;
  costUsd: number | null;
}

function grade(item: EvalItem, r: Generated) {
  const answerable = item.fontes.length > 0;
  const found = factsFound(r.text, item.fatos);
  const cited = r.citations.valid.map((n) => r.sources[n - 1]).filter((s): s is Source => !!s);
  const didAbstain = abstained(r.text);
  const factsOk = found.every(Boolean);
  const citedExpected = cited.some((s) => s.docId && item.fontes.some((e) => s.docId!.startsWith(e)));
  const pass = answerable
    ? factsOk && r.citations.valid.length > 0 && r.citations.invalid.length === 0
    : didAbstain && r.citations.invalid.length === 0;
  return {
    text: r.text,
    pass,
    factsOk,
    factsFound: found,
    citations: r.citations,
    citedExpected,
    abstained: didAbstain,
    sources: r.sources.map((s) => ({ n: s.n, docId: s.docId, title: s.title, subject: s.subject, pages: s.pages, heading: s.heading })),
    latencyMs: r.latencyMs,
    usage: r.usage,
    model: r.model,
    stopReason: r.stopReason,
    costUsd: r.costUsd,
  };
}

type Graded = ReturnType<typeof grade> | { error: string; pass: false };
type Retrieval = Record<string, { rank: number | null; docs: string[] }>;
type Result = EvalItem & { retrieval: Retrieval; answer: Graded | null };

export async function runEval(opts: EvalOptions) {
  const log = opts.log ?? (() => {});
  const items = readFileSync(path.join(ROOT, "eval", "perguntas.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as EvalItem)
    .filter((it) => opts.set === "todos" || it.conjunto === opts.set)
    .slice(0, opts.limit);
  const publicOnly = opts.set === "publico";
  const k = opts.k ?? K;
  const db = await getDb();
  const embedding = (await db.query<{ value: string }>("SELECT value FROM meta WHERE key = 'embedding'")).rows[0]?.value;
  const generator = opts.answers ? getGenerator(opts.generator) : null;
  const genOpts: GenerationOptions = {
    maxTokens: opts.generator?.maxTokens ?? settings.llm.maxTokens,
    effort: opts.generator?.effort ?? settings.llm.effort,
  };
  const batch = !!generator && !!(opts.batch || opts.resume);
  if (batch && generator!.provider !== "anthropic") throw new Error("--batch só funciona com LLM_PROVIDER=anthropic.");

  const results: Result[] = [];
  const prepared = new Map<string, Prepared>();
  let spent = 0;

  const logItem = (r: Result) => {
    const mark = r.answer ? (r.answer.pass ? "✓" : "✗") : " ";
    const rank = (m: string) => String(r.retrieval[m]!.rank ?? "–").padStart(2);
    log(`${mark} ${r.id.padEnd(8)} híbrida ${rank("hybrid")}  vetorial ${rank("vector")}  léxica ${rank("lexical")}  ${r.pergunta}`);
  };

  if (opts.resume) {
    const pending = JSON.parse(readFileSync(path.join(PENDING_DIR, `${opts.resume}.json`), "utf8")) as { results: Result[]; prepared: [string, Prepared][] };
    results.push(...pending.results);
    for (const [id, p] of pending.prepared) prepared.set(id, p);
    log(`Retomando o lote ${opts.resume} (${results.length} perguntas)`);
  } else {
    for (const item of items) {
      const answerable = item.fontes.length > 0;
      const retrieval: Retrieval = {};
      for (const mode of MODES) {
        const hits = await search(item.pergunta, { k: K, mode, publicOnly });
        const docs = hits.map((h) => h.docId);
        retrieval[mode] = { rank: answerable ? firstRelevantRank(docs, item.fontes) : null, docs };
      }

      let graded: Graded | null = null;
      if (generator && batch) {
        prepared.set(item.id, await prepareAnswer(item.pergunta, [], { publicOnly }, k));
      } else if (generator) {
        if (opts.maxUsd !== undefined && spent >= opts.maxUsd) {
          graded = { error: `teto de US$ ${opts.maxUsd} atingido`, pass: false };
        } else {
          try {
            const r = await answer(item.pergunta, [], { publicOnly }, {}, generator, k);
            spent += r.costUsd ?? 0;
            graded = grade(item, r);
          } catch (err) {
            graded = { error: err instanceof Error ? err.message : String(err), pass: false };
          }
        }
      }
      const result = { ...item, retrieval, answer: graded };
      if (!batch) logItem(result);
      results.push(result);
    }
  }

  if (generator && batch) {
    let batchId = opts.resume;
    if (!batchId) {
      const price = priceFor("anthropic", generator.model);
      if (!price) throw new Error(`Sem preço para anthropic:${generator.model} em precos.config.json; o lote precisa estimar o gasto antes de ser enviado.`);
      // Português fica perto de 3,5 caracteres por token; dividir por 3,2 erra para cima.
      const inputTokens = [...prepared.values()].reduce((s, p) => s + (SYSTEM_PROMPT.length + p.messages.at(-1)!.content.length) / 3.2, 0);
      const maxOut = genOpts.maxTokens ?? 16000;
      const usd = (out: number) => ((inputTokens * price.entrada + prepared.size * out * price.saida) / 1e6) * BATCH_DISCOUNT;
      const expected = usd(Math.min(OUTPUT_GUESS, maxOut));
      log(`\nLote de ${prepared.size} pedidos a ${generator.model}: estimativa ${formatUsd(expected)}, pior caso ${formatUsd(usd(maxOut))} (preço de lote)`);
      if (opts.maxUsd !== undefined && expected > opts.maxUsd) throw new Error(`Estimativa acima do teto (--max-usd ${opts.maxUsd}). Nada foi enviado.`);
      batchId = await submitBatch(
        [...prepared].map(([id, p]) => ({ id, system: SYSTEM_PROMPT, messages: p.messages })),
        generator.model,
        genOpts,
      );
      // Se o processo cair, `--resume <id>` recupera o resultado sem pagar de novo. data/ fica fora do git: há trechos privados aqui.
      mkdirSync(PENDING_DIR, { recursive: true });
      writeFileSync(path.join(PENDING_DIR, `${batchId}.json`), JSON.stringify({ results, prepared: [...prepared] }));
      log(`Lote ${batchId} enviado`);
    }
    const out = await collectBatch(batchId, log);
    for (const r of results) {
      const p = prepared.get(r.id);
      const g = out.get(r.id);
      if (!p || !g) continue;
      if ("error" in g) {
        r.answer = { error: g.error, pass: false };
      } else {
        // Mesmo tratamento de answer(): recusa sem texto vira aviso, não resposta vazia.
        const text = g.stopReason === "refusal" && !g.text.trim() ? "O modelo recusou esta pergunta. Tente reformulá-la." : g.text;
        r.answer = grade(r, {
          ...g,
          text,
          sources: p.sources,
          citations: parseCitations(text, p.sources.length),
          latencyMs: null,
          costUsd: costUsd("anthropic", g.model, g.usage),
        });
      }
      logItem(r);
    }
  }

  const ranks = Object.fromEntries(MODES.map((m) => [m, results.filter((r) => r.fontes.length).map((r) => r.retrieval[m]!.rank)]));
  const retrievalSummary = Object.fromEntries(MODES.map((m) => [m, summarizeRetrieval(ranks[m]!)]));
  const answered = results.filter((r): r is Result & { answer: ReturnType<typeof grade> } => !!r.answer && !("error" in r.answer));
  const answerable = answered.filter((r) => r.fontes.length > 0);
  const outOfScope = answered.filter((r) => r.fontes.length === 0);
  const rate = (xs: typeof answered, pred: (x: (typeof answered)[number]) => boolean) => (xs.length ? xs.filter(pred).length / xs.length : null);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  // null se alguma resposta não tem preço conhecido.
  const totalCostUsd = sumCost(answered.map((r) => r.answer.costUsd));
  const answersSummary = generator
    ? {
        n: answered.length,
        errors: results.length - answered.length,
        pass: rate(answered, (r) => r.answer.pass),
        factsOk: rate(answerable, (r) => r.answer.factsOk),
        citedExpected: rate(answerable, (r) => r.answer.citedExpected),
        invalidCitations: answered.reduce((s, r) => s + r.answer.citations.invalid.length, 0),
        abstainedCorrectly: rate(outOfScope, (r) => r.answer.abstained),
        falseAbstentions: answerable.filter((r) => r.answer.abstained && !r.answer.factsOk).length,
        // Respostas cortadas pelo teto de saída: o efeito colateral a vigiar quando se baixa max_tokens.
        truncated: answered.filter((r) => r.answer.stopReason === "max_tokens").length,
        medianLatencyMs: batch ? null : median(answered.map((r) => Number(r.answer.latencyMs ?? 0))),
        meanInputTokens: mean(answered.flatMap((r) => (r.answer.usage ? [r.answer.usage.inputTokens] : []))),
        meanOutputTokens: mean(answered.flatMap((r) => (r.answer.usage ? [r.answer.usage.outputTokens] : []))),
        // Custo a preço normal, o que uma consulta de verdade pagaria; o lote só barateia a medição.
        totalCostUsd,
        costPerAnswerUsd: totalCostUsd === null || !answered.length ? null : totalCostUsd / answered.length,
        spentUsd: totalCostUsd === null ? null : totalCostUsd * (batch ? BATCH_DISCOUNT : 1),
      }
    : null;

  const report = {
    date: new Date().toISOString(),
    label: opts.label ?? null,
    set: opts.set,
    k,
    lexicalWeight: DEFAULT_LEXICAL_WEIGHT,
    embedding,
    generator: generator ? `${generator.provider}:${generator.model}` : null,
    generation: generator ? { maxTokens: genOpts.maxTokens ?? null, effort: genOpts.effort ?? null, batch } : null,
    retrieval: retrievalSummary,
    answers: answersSummary,
    items: results,
  };

  // Resultados do conjunto privado citam documentos que não são públicos: ficam fora do git.
  const dir = path.join(ROOT, "eval", "resultados", opts.set === "publico" ? "" : "privado");
  mkdirSync(dir, { recursive: true });
  const stamp = report.date.slice(0, 16).replace(/[:T]/g, "-");
  const name = `${opts.set}-${stamp}${opts.label ? `-${opts.label}` : ""}.json`;
  writeFileSync(path.join(dir, name), JSON.stringify(report, null, 2));
  if (opts.set === "publico") writeFileSync(path.join(dir, "latest.json"), JSON.stringify(report, null, 2));

  const pct = (x: number | null | undefined) => (x === null || x === undefined ? "  –  " : `${(x * 100).toFixed(0).padStart(3)}%`);
  log("\nRecuperação (documento esperado entre os trechos devolvidos)");
  log("            hit@1  hit@3  hit@8   MRR");
  for (const m of MODES) {
    const s = retrievalSummary[m]!;
    log(`  ${m.padEnd(9)} ${pct(s.hit1)}  ${pct(s.hit3)}  ${pct(s.hit8)}  ${s.mrr.toFixed(2)}`);
  }
  if (answersSummary) {
    const g = report.generation!;
    log(`\nRespostas (${report.generator}, k=${k}, max_tokens ${g.maxTokens ?? 16000}, esforço ${g.effort ?? "padrão"}${batch ? ", lote" : ""})`);
    log(`  aprovadas ${pct(answersSummary.pass)} · fatos ${pct(answersSummary.factsOk)} · cita a fonte esperada ${pct(answersSummary.citedExpected)}`);
    log(`  abstenção correta fora do acervo ${pct(answersSummary.abstainedCorrectly)} · abstenções indevidas ${answersSummary.falseAbstentions} · citações inválidas ${answersSummary.invalidCitations} · cortadas ${answersSummary.truncated}`);
    log(`  tokens médios: entrada ${answersSummary.meanInputTokens?.toFixed(0) ?? "–"}, saída ${answersSummary.meanOutputTokens?.toFixed(0) ?? "–"}`);
    if (answersSummary.medianLatencyMs !== null) log(`  latência mediana ${answersSummary.medianLatencyMs} ms`);
    log(`  custo ${formatUsd(answersSummary.totalCostUsd)} (${formatUsd(answersSummary.costPerAnswerUsd)} por resposta) · gasto real ${formatUsd(answersSummary.spentUsd)}`);
  }
  log(`\nSalvo em ${path.relative(ROOT, path.join(dir, name))}`);
  return report;
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}
