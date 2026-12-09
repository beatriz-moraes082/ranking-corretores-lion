// Servidor do painel de ranking de corretores (Lion Negocios Imobiliarios).
// - Guarda o token do Supremo no servidor (nunca vai pro browser).
// - Expoe /api/ranking?inicio=YYYY-MM-DD&fim=YYYY-MM-DD com metricas agregadas.
// - Serve o painel estatico de /public.
// Sem dependencias externas: usa apenas modulos nativos do Node (>=20).

import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchLeadsPorPeriodo, fetchVendidos, statusLimite, orcamento, buscasIncompletas, andamentoPeriodo, paginasPendentes } from "./src/supremo.mjs";
import { agregar, escanearParados, agregarEvolucao, nivelFunil } from "./src/aggregate.mjs";
import { criarArmazem } from "./src/armazem.mjs";
import { lerAcesso, sessao, entrar, entrarTV, cookieSair, bloqueado } from "./src/acesso.mjs";
import { calcularPerfis, PESOS } from "./src/perfis.mjs";
import { montarResumo, marcaResumo, tituloResumo, textoResumo, idsNoTexto, resumosAnteriores, criarTarefa } from "./src/resumo-propostas.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// Datas do Supremo vem no horario local (Maceio, UTC-3). Sem isso, no Render (UTC)
// o "hoje" vira o dia seguinte depois das 21h.
process.env.TZ ||= "America/Maceio";

// --- .env simples (opcional) ---
function loadEnv() {
  const f = join(__dirname, ".env");
  if (!existsSync(f)) return;
  for (const linha of readFileSync(f, "utf8").split("\n")) {
    const m = linha.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnv();

const TOKEN = process.env.SUPREMO_TOKEN;
// Login dos gerentes e link da TV (src/acesso.mjs). null = login desligado.
const ACESSO = lerAcesso(__dirname);
const PORT = Number(process.env.PORT) || 8787;
// Janela (em dias) da varredura global de "leads parados", independente do periodo do painel.
const ALERTA_DIAS = Number(process.env.ALERTA_DIAS) || 45;

if (!TOKEN || TOKEN.includes("cole_seu_token")) {
  console.error("\n[ERRO] Defina SUPREMO_TOKEN no arquivo .env (copie de .env.example).\n");
  process.exit(1);
}

// --- Dados: duas bases, atualizadas por AGENDA, e tudo calculado a partir delas ---
// Agenda (horário de Maceió, segunda a sábado, 8h às 19h):
//   - leads de HOJE: a cada 30 min (1-2 páginas), juntados à base do mês
//   - mês atual inteiro: às 8h, 12h e 17h (atualiza situação, funil e parados)
//   - vendidos: junto com a das 17h (e se faltar)
//   - mês anterior: uma vez por dia
//   - fora do horário e no domingo: nada (exceto se faltar alguma base)
// Bloqueio (429): a busca para na hora e nada sai por 30-60 min.
// O Supremo bloqueia (HTTP 429) quando recebe consultas demais. Ranking, semana,
// leads parados e evolução saem das duas bases (mês atual e anterior) sem nova
// consulta. Com a agenda, fica em torno de 200 páginas por dia.
const CACHE_DIR = join(__dirname, ".cache");
const CACHE_FILE = join(CACHE_DIR, "dados-v3.json");
// BASE_TTL_MIN (e não o antigo CACHE_TTL_MIN=15 que ainda está no Render): renovar
// o mês atual mais vezes que isso volta a encostar no limite do Supremo.
const HOJE_A_CADA = (Number(process.env.BASE_TTL_MIN) || 30) * 60 * 1000; // leads de hoje
const HORARIOS_MES = [8, 12, 17];   // atualizações completas do mês atual
const EXPEDIENTE = [8, 19];         // das 8h às 19h
const ANTERIOR_TTL = 6 * 60 * 60 * 1000; // períodos avulsos (fora das bases)
const MAX_PERIODOS = 12; // períodos fora das bases (raros) ficam num cache próprio

let baseAtual = null;    // { ts, inicio, fim, rows }
let baseAnterior = null; // { ts, inicio, fim, rows }
let vendidosCache = null; // { ts, tsCompleto, rows }
const avulsos = new Map(); // "inicio|fim" -> { ts, data } (períodos fora das bases)
const linhasAvulsas = new Map(); // "inicio|fim" -> leads recém-baixados, até virarem ranking em avulsos
const emVoo = new Map();   // dedupe de buscas simultâneas

// Só os campos que o painel usa (sem "interesses"/"anotacoes", que são textos longos).
const CAMPOS = ["nome_pessoa", "telefone_pessoa", "nome_origem", "data_captura", "data_qualificado", "data_com_corretor",
  "data_ultima_interacao", "nome_qualificador", "nome_corretor", "nome_status", "etapa", "nome_etapa",
  "data_vendido_perdido", "nome_situacao", "valor_vendido", "motivo_perda", "id", "nome_campanha", "nome_empreendimento"];
const enxugar = (rows) => rows.map((r) => Object.fromEntries(CAMPOS.map((k) => [k, r[k] ?? null])));

function faixas(hoje = new Date()) {
  return {
    atual: { inicio: isoDate(new Date(hoje.getFullYear(), hoje.getMonth(), 1)), fim: isoDate(hoje) },
    anterior: { inicio: isoDate(new Date(hoje.getFullYear(), hoje.getMonth() - 1, 1)), fim: isoDate(new Date(hoje.getFullYear(), hoje.getMonth(), 0)) },
  };
}
const fresco = (e, ttl) => !!e && Date.now() - e.ts < ttl;

// --- persistência: disco + (opcional) Render Key Value em KV_URL ---
const armazem = criarArmazem(process.env.KV_URL);
const KV_CHAVE = "elite-lion:dados:v3";
let kvAgendado = null;
function montarCache() {
  const per = [...avulsos.entries()].sort((a, b) => b[1].ts - a[1].ts).slice(0, MAX_PERIODOS);
  return { versao: 3, baseAtual, baseAnterior, vendidos: vendidosCache, avulsos: Object.fromEntries(per) };
}
function aplicarCache(obj, origem) {
  if (!obj || obj.versao !== 3) return;
  const novo = (a, b) => (!a ? b : !b ? a : (b.ts || 0) > (a.ts || 0) ? b : a);
  baseAtual = novo(baseAtual, obj.baseAtual);
  baseAnterior = novo(baseAnterior, obj.baseAnterior);
  vendidosCache = novo(vendidosCache, obj.vendidos);
  for (const [k, v] of Object.entries(obj.avulsos || {})) if (!avulsos.has(k) || v.ts > avulsos.get(k).ts) avulsos.set(k, v);
  console.log(`  dados carregados do ${origem} (mês atual: ${baseAtual?.rows.length ?? 0} leads, anterior: ${baseAnterior?.rows.length ?? 0})`);
}
async function persistir() {
  try {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(CACHE_FILE, JSON.stringify(montarCache()));
  } catch {}
  if (armazem && !kvAgendado) {
    kvAgendado = setTimeout(() => {
      kvAgendado = null;
      armazem.set(KV_CHAVE, JSON.stringify(montarCache())).catch((e) => console.error("  [kv] falha ao gravar:", e.message));
    }, 20_000);
  }
}
function carregarCacheDisco() {
  try { if (existsSync(CACHE_FILE)) aplicarCache(JSON.parse(readFileSync(CACHE_FILE, "utf8")), "disco"); } catch {}
}
async function carregarCacheKV() {
  if (!armazem) return;
  try {
    const bruto = await armazem.get(KV_CHAVE);
    if (bruto) aplicarCache(JSON.parse(bruto), "Key Value"); else console.log("  [kv] vazio (primeira vez)");
  } catch (e) { console.error("  [kv] falha ao ler:", e.message); }
}

// --- buscas (as únicas que vão ao Supremo) ---
function umaVez(chave, fn) {
  if (emVoo.has(chave)) return emVoo.get(chave);
  const p = fn().finally(() => emVoo.delete(chave));
  emVoo.set(chave, p);
  return p;
}
const baseValida = (b, faixa) => !!b && b.inicio === faixa.inicio;
// Horário atual na agenda: em expediente? qual o último horário completo do mês?
function momento(agora = new Date()) {
  const h = agora.getHours() + agora.getMinutes() / 60;
  const expediente = agora.getDay() !== 0 && h >= EXPEDIENTE[0] && h < EXPEDIENTE[1];
  const passou = HORARIOS_MES.filter((x) => h >= x);
  return { hoje: isoDate(agora), expediente, slot: passou.length ? `${isoDate(agora)}@${passou.at(-1)}` : null, slotHora: passou.at(-1) };
}
function buscarBase(qual) {
  return umaVez(`base:${qual}`, async () => {
    const faixa = faixas()[qual];
    const { rows } = await fetchLeadsPorPeriodo(TOKEN, faixa.inicio, faixa.fim);
    // slot: marca qual horário da agenda esta busca completa já atendeu
    const base = { ts: Date.now(), tsHoje: Date.now(), slot: momento().slot, dia: momento().hoje, ...faixa, rows: enxugar(rows) };
    if (qual === "atual") baseAtual = base; else baseAnterior = base;
    memo.clear();
    console.log(`  [dados] base ${qual} atualizada: ${rows.length} leads`);
    persistir();
    return base;
  });
}
// Só os leads de hoje (1-2 páginas), trocando os de hoje que já estavam na base.
// Com "desde", busca do dia da última atualização até hoje: depois de dias com o
// servidor dormindo, os leads novos aparecem em minutos, sem esperar o mês inteiro.
function buscarHoje(desde = momento().hoje) {
  return umaVez("base:hoje", async () => {
    const hoje = momento().hoje;
    const { rows } = await fetchLeadsPorPeriodo(TOKEN, desde, hoje);
    if (!baseAtual) return;
    baseAtual.rows = baseAtual.rows.filter((r) => dia(r.data_captura) < desde).concat(enxugar(rows));
    baseAtual.fim = hoje;
    baseAtual.tsHoje = Date.now();
    memo.clear();
    console.log(`  [dados] leads de ${desde === hoje ? "hoje" : `${desde} a ${hoje}`} atualizados: ${rows.length}`);
    persistir();
  });
}
// Vendas: o Supremo devolve a lista pela data de captura (lead mais novo primeiro).
// As 2 primeiras páginas já cobrem os leads captados nos últimos ~2 anos, onde estão
// quase todas as vendas novas: no dia a dia só elas (segundos, em vez de ~50 min
// das 26 páginas). A lista completa, uma vez por semana de madrugada, traz a venda
// rara de lead antigo e tira as vendas desfeitas.
const VENDAS_PAGINAS_RECENTES = 2;
const VENDAS_COMPLETA_A_CADA = 7 * 24 * 60 * 60 * 1000;
const vendasCompletaEm = () => vendidosCache?.tsCompleto ?? vendidosCache?.ts ?? 0;
function buscarVendidos() {
  return umaVez("vendidos", async () => {
    const { rows } = await fetchVendidos(TOKEN);
    vendidosCache = { ts: Date.now(), tsCompleto: Date.now(), rows: enxugar(rows) };
    memo.clear();
    persistir();
    return vendidosCache;
  });
}
function buscarVendidosRecentes() {
  return umaVez("vendidos:recentes", async () => {
    const { rows } = await fetchVendidos(TOKEN, { maxPaginas: VENDAS_PAGINAS_RECENTES, rotulo: "recentes" });
    const porId = new Map((vendidosCache?.rows || []).map((r) => [String(r.id), r]));
    for (const r of enxugar(rows)) porId.set(String(r.id), r);
    vendidosCache = { ts: Date.now(), tsCompleto: vendasCompletaEm(), rows: [...porId.values()] };
    memo.clear();
    console.log(`  [dados] vendas recentes atualizadas: ${rows.length} (lista com ${vendidosCache.rows.length})`);
    persistir();
    return vendidosCache;
  });
}
// Vendas = lista de vendidos + leads vendidos (etapa 4) das bases de leads.
// A lista de vendidos só é baixada 1x por dia; a base do mês atualiza a cada 30 min.
// Sem a união, uma venda de lead recente só entrava no ranking no dia seguinte (em
// 09/12/2026, 4 leads de dezembro estavam vendidos no Supremo e o painel mostrava 0).
// A versão da base vale sobre a da lista, por ser mais nova: venda desfeita sai.
function vendidosCompletos() {
  const porId = new Map((vendidosCache?.rows || []).map((r) => [String(r.id), r]));
  for (const b of [...historico.values(), baseAnterior, baseAtual]) if (b) for (const l of b.rows) {
    const id = String(l.id);
    if (String(l.etapa ?? "") === "4") porId.set(id, l);
    else if (porId.has(id) && b === baseAtual) porId.delete(id);
  }
  return [...porId.values()];
}

// --- histórico: meses antigos guardados, um por chave (Key Value e disco) ---
// Além do mês atual e do anterior, guarda HISTORICO_MESES meses para trás. Cada
// mês é baixado uma vez, fora do expediente, e revisto a cada 14 dias (a situação
// dos leads antigos ainda muda). Assim qualquer período nessa janela abre na hora.
const HISTORICO_MESES = Number(process.env.HISTORICO_MESES ?? 10);
const HIST_REVER = 14 * 24 * 60 * 60 * 1000;
const HIST_VALIDADE = 3 * 24 * 60 * 60 * 1000; // páginas de um mês pela metade servem por 3 dias
const KV_HIST = "elite-lion:hist:";
const historico = new Map(); // "YYYY-MM" -> { ts, mes, inicio, fim, rows }
// Do mais recente (dois meses atrás) ao mais antigo.
function mesesHistorico(hoje = new Date()) {
  const out = [];
  for (let i = 2; i < 2 + HISTORICO_MESES; i++) {
    const ini = new Date(hoje.getFullYear(), hoje.getMonth() - i, 1);
    out.push({ mes: isoDate(ini).slice(0, 7), inicio: isoDate(ini), fim: isoDate(new Date(hoje.getFullYear(), hoje.getMonth() - i + 1, 0)) });
  }
  return out;
}
const arquivoMes = (mes) => join(CACHE_DIR, `hist-${mes}.json`);
async function guardarMes(h) {
  historico.set(h.mes, h);
  memo.clear();
  try { await mkdir(CACHE_DIR, { recursive: true }); await writeFile(arquivoMes(h.mes), JSON.stringify(h)); } catch {}
  if (armazem) await armazem.set(KV_HIST + h.mes, JSON.stringify(h)).catch((e) => console.error(`  [kv] falha ao gravar ${h.mes}:`, e.message));
}
async function carregarHistorico() {
  for (const m of mesesHistorico()) {
    let h = null;
    try { if (existsSync(arquivoMes(m.mes))) h = JSON.parse(readFileSync(arquivoMes(m.mes), "utf8")); } catch {}
    if (armazem) {
      try { const b = await armazem.get(KV_HIST + m.mes); if (b) { const k = JSON.parse(b); if (!h || k.ts > h.ts) h = k; } }
      catch (e) { console.error(`  [kv] falha ao ler ${m.mes}:`, e.message); }
    }
    if (h?.rows) historico.set(m.mes, h);
  }
  console.log(`  histórico: ${historico.size} de ${HISTORICO_MESES} meses guardados`);
}
// noturna: para quando começa o expediente (as páginas baixadas ficam para a próxima)
function buscarMes(m, { noturna = false } = {}) {
  return umaVez(`hist:${m.mes}`, async () => {
    const { rows } = await fetchLeadsPorPeriodo(TOKEN, m.inicio, m.fim, { validade: HIST_VALIDADE, parar: noturna ? () => momento().expediente : null });
    await guardarMes({ ts: Date.now(), ...m, rows: enxugar(rows) });
    console.log(`  [dados] histórico ${m.mes}: ${rows.length} leads`);
  });
}
// Próximo mês a baixar: primeiro os que faltam (do mais recente), depois o mais desatualizado.
function proximoMes() {
  const meses = mesesHistorico();
  return meses.find((m) => !historico.has(m.mes))
    || meses.filter((m) => Date.now() - historico.get(m.mes).ts > HIST_REVER).sort((a, b) => historico.get(a.mes).ts - historico.get(b.mes).ts)[0]
    || null;
}
// No plano grátis o Render desliga o servidor depois de 15 min sem visitas, e a
// busca da noite parava junto. Enquanto houver busca em andamento (ou mês antigo
// para baixar fora do expediente), o servidor visita a si mesmo a cada 10 min;
// sem trabalho, volta a dormir normalmente.
function manterAcordado() {
  const url = process.env.RENDER_EXTERNAL_URL;
  if (!url) return;
  if (emVoo.size || (!momento().expediente && proximoMes())) fetch(`${url}/api/status`, { signal: AbortSignal.timeout(30000) }).catch(() => {});
}

// Renova o que venceu, em sequência (é o único lugar que consulta o Supremo
// periodicamente). Ordem: o que a TV mostra primeiro.
// A agenda roda a cada 5 min, mas só consulta o Supremo quando algo está na hora.
let renovando = false, renovandoDesde = 0, ultimaAgenda = null, erroAgenda = null;
const iniciouEm = Date.now();
async function renovar() {
  // trava de segurança: uma rodada sem nenhuma consulta bem-sucedida há 20 min é
  // liberada (com o limite de consultas, uma rodada normal passa de 1 h)
  if (renovando && Date.now() - Math.max(renovandoDesde, statusLimite().ultimoSucesso) > 20 * 60 * 1000) { console.warn("  [dados] agenda presa, liberando"); renovando = false; emVoo.clear(); }
  if (renovando || statusLimite().pausado) return;
  renovando = true; renovandoDesde = Date.now(); ultimaAgenda = Date.now();
  try {
    const f = faixas();
    const m = momento();
    // 0) virou o mês: o anterior vai para o histórico e o mês que acabou vira o
    //    anterior (sem esperar baixar tudo de novo; ele é revisto à noite)
    if (baseAnterior && !baseValida(baseAnterior, f.anterior)) {
      const mes = baseAnterior.inicio.slice(0, 7);
      if (mesesHistorico().some((x) => x.mes === mes) && !(historico.get(mes)?.ts > baseAnterior.ts))
        await guardarMes({ ts: baseAnterior.ts, mes, inicio: baseAnterior.inicio, fim: baseAnterior.fim, rows: baseAnterior.rows });
    }
    if (baseAtual && baseAtual.inicio === f.anterior.inicio) {
      baseAnterior = { ...baseAtual, fim: f.anterior.fim, dia: "" };
      baseAtual = null;
      memo.clear();
    }
    // 1) falta alguma base (servidor acabou de subir ou virou o mês): busca já
    if (!baseValida(baseAtual, f.atual)) await buscarBase("atual");
    if (!vendidosCache) await buscarVendidosRecentes(); // a completa vem de madrugada
    if (!baseValida(baseAnterior, f.anterior)) await buscarBase("anterior");
    // 1b) a base guardada parou num dia anterior (servidor dormiu): primeiro os dias
    //     que faltam e as vendas recentes, se passaram de 1 dia (poucas páginas);
    //     o mês inteiro vem depois, para atualizar a situação dos leads mais antigos
    const ultimoDia = isoDate(new Date(Math.max(baseAtual.ts, baseAtual.tsHoje || 0)));
    if (ultimoDia < m.hoje) await buscarHoje(ultimoDia < f.atual.inicio ? f.atual.inicio : ultimoDia);
    if (Date.now() - vendidosCache.ts > 24 * 60 * 60 * 1000) await buscarVendidosRecentes();
    // 2) mês atual completo nos horários da agenda (8h, 12h, 17h), uma vez cada
    if (m.expediente && m.slot && baseAtual.slot !== m.slot) {
      await buscarBase("atual");
      if (m.slotHora === 17) await buscarVendidosRecentes();
    }
    // 3) leads de hoje a cada 30 min no expediente
    else if (m.expediente && Date.now() - (baseAtual.tsHoje || baseAtual.ts) >= HOJE_A_CADA) await buscarHoje();
    // 4) mês anterior uma vez por dia: fora do expediente se o servidor estiver
    //    acordado; senão, junto da janela das 17h
    const anteriorDeOntem = (baseAnterior.dia || "") < m.hoje;
    if (anteriorDeOntem && (!m.expediente || m.slotHora === 17)) await buscarBase("anterior");
    if (Date.now() - vendidosCache.ts > 24 * 60 * 60 * 1000) await buscarVendidosRecentes();
    if (!m.expediente && Date.now() - vendasCompletaEm() > VENDAS_COMPLETA_A_CADA) await buscarVendidos();
    erroAgenda = null;
  } catch (e) {
    erroAgenda = { em: Date.now(), msg: e.message };
    console.error("  [dados] agenda:", e.message);
  } finally {
    renovando = false;
  }
  // 5) fora do expediente, sem outra busca: um mês do histórico por vez
  if (!momento().expediente && !emVoo.size && !statusLimite().pausado) {
    const p = proximoMes();
    if (p) buscarMes(p, { noturna: true }).catch((e) => console.error(`  [dados] histórico ${p.mes}:`, e.message));
  }
  await resumoSemanal().catch(() => {});
}

// --- resumo semanal de propostas x campanhas (tarefa no ClickUp) ---
// Toda segunda (RESUMO_DIA) a partir das 9h (RESUMO_HORA), depois que o mês atual
// foi baixado no dia. Só cria a tarefa se houver proposta nova. Se a segunda
// falhar (servidor dormindo, Supremo bloqueado), tenta de terça a sábado.
const RESUMO = {
  token: process.env.CLICKUP_TOKEN,
  lista: process.env.CLICKUP_LISTA_PROPOSTAS,
  responsavel: process.env.CLICKUP_RESPONSAVEL,
  campo: process.env.CLICKUP_CAMPO_CLIENTE,
  dia: Number(process.env.RESUMO_DIA ?? 1),
  hora: Number(process.env.RESUMO_HORA ?? 9),
};
const resumoAtivo = !!(RESUMO.token && RESUMO.lista);
let resumoFeito = null, resumoTentativa = 0, resumoUltimo = null, resumoErro = null;
// Semana anterior ao dia do resumo (segunda) desta semana. De terça a sábado
// continua sendo a mesma semana: assim uma segunda que falhou é recuperada depois.
const diasDesdeResumo = (agora) => (agora.getDay() - RESUMO.dia + 7) % 7;
function semanaPassada(agora = new Date()) {
  const ref = new Date(agora); ref.setDate(agora.getDate() - diasDesdeResumo(agora));
  const fim = new Date(ref); fim.setDate(ref.getDate() - 1);
  const inicio = new Date(ref); inicio.setDate(ref.getDate() - 7);
  return { inicio: isoDate(inicio), fim: isoDate(fim) };
}
function calcularResumo(jaEnviados, agora = new Date()) {
  const s = semanaPassada(agora);
  const baseInicio = (baseAnterior || baseAtual).inicio;
  const leads = linhasEntre(baseInicio, isoDate(agora));
  return montarResumo({ leads, jaEnviados, periodo: { ...s, baseInicio, baseFim: isoDate(agora) } });
}
async function resumoSemanal(agora = new Date()) {
  if (!resumoAtivo) return;
  const m = momento(agora);
  const semana = semanaPassada(agora).inicio;
  // no dia do resumo a partir de RESUMO_HORA; nos 5 dias seguintes, recupera se faltou
  // (a tarefa da semana já criada no ClickUp evita duplicar)
  const dias = diasDesdeResumo(agora);
  if (resumoFeito === semana || dias > 5 || (dias === 0 && agora.getHours() < RESUMO.hora) || !m.expediente) return;
  // dados do dia: base do mês baixada hoje e mês anterior presente
  if (!baseAtual || baseAtual.dia !== m.hoje || !baseAnterior) return;
  if (Date.now() - resumoTentativa < 60 * 60 * 1000) return; // falhou há pouco: tenta de hora em hora
  resumoTentativa = Date.now();
  try {
    const anteriores = await resumosAnteriores(RESUMO.token, RESUMO.lista);
    const r = calcularResumo(new Set(anteriores.flatMap((t) => idsNoTexto(t.markdown_description || t.description))), agora);
    const nome = tituloResumo(r);
    const marca = marcaResumo(r);
    if (anteriores.some((t) => (t.name || "").startsWith(marca))) {
      resumoFeito = semana;
    } else if (!r.novas) {
      console.log("  [resumo] nenhuma proposta nova na semana; nada criado");
      resumoFeito = semana; resumoUltimo = { em: Date.now(), novas: 0 };
    } else {
      const prazo = new Date(agora); prazo.setHours(18, 0, 0, 0);
      const t = await criarTarefa(RESUMO.token, RESUMO.lista, { nome, texto: textoResumo(r), responsavel: RESUMO.responsavel, campo: RESUMO.campo, prazo: prazo.getTime() });
      console.log(`  [resumo] tarefa criada no ClickUp: ${t.url || t.id} (${r.novas} propostas)`);
      resumoFeito = semana; resumoUltimo = { em: Date.now(), novas: r.novas, url: t.url || null };
    }
    resumoErro = null;
  } catch (e) {
    resumoErro = { em: Date.now(), msg: e.message };
    console.error("  [resumo]", e.message);
  }
}

// Diagnóstico sem consultar o Supremo: /api/status
function statusServidor() {
  const h = (t) => (t ? new Date(t).toLocaleString("pt-BR") : null);
  const b = (x) => x && { leads: x.rows.length, de: x.inicio, ate: x.fim, baixadaEm: h(x.ts), hojeEm: h(x.tsHoje), slot: x.slot || null, dia: x.dia || null };
  const lim = statusLimite();
  return {
    agora: h(Date.now()), ligadoDesde: h(iniciouEm), agenda: momento(),
    baseAtual: b(baseAtual), baseAnterior: b(baseAnterior), vendidos: vendidosCache && { qtd: vendidosCache.rows.length, em: h(vendidosCache.ts), completaEm: h(vendasCompletaEm()) },
    renovando, renovandoDesde: renovando ? h(renovandoDesde) : null, ultimaAgenda: h(ultimaAgenda),
    erroAgenda: erroAgenda && { em: h(erroAgenda.em), msg: erroAgenda.msg }, buscasEmAndamento: [...emVoo.keys()],
    supremo: { pausadoAte: lim.pausado ? h(lim.retomaEm) : null, ultimoSucesso: h(lim.ultimoSucesso), ultimo429: h(lim.ultimo429), consultasDesdeQueLigou: lim.consultas },
    orcamento: (() => { const o = orcamento(); return { fichas: o.fichas, rajada: o.rajada, umaACada: `${o.intervaloSeg}s`, proximaFicha: h(o.proximaFicha) }; })(),
    buscasIncompletas: buscasIncompletas(),
    keyValue: !!armazem,
    historico: {
      meses: HISTORICO_MESES,
      guardados: mesesHistorico().filter((x) => historico.has(x.mes)).map((x) => ({ mes: x.mes, leads: historico.get(x.mes).rows.length, em: h(historico.get(x.mes).ts) })),
      faltam: mesesHistorico().filter((x) => !historico.has(x.mes)).map((x) => x.mes),
    },
    resumoPropostas: {
      ativo: resumoAtivo, semanaFeita: resumoFeito,
      ultimo: resumoUltimo && { ...resumoUltimo, em: h(resumoUltimo.em) },
      erro: resumoErro && { em: h(resumoErro.em), msg: resumoErro.msg },
    },
  };
}

// --- cálculos (sem rede) ---
const memo = new Map(); // resultados derivados; zera quando uma base muda
const dia = (s) => (s ? String(s).slice(0, 10) : "");
function linhasEntre(inicio, fim) {
  const out = [];
  const meses = [...historico.values()].filter((h) => h.fim >= inicio && h.inicio <= fim);
  for (const b of [...meses, baseAnterior, baseAtual]) if (b) for (const r of b.rows) { const d = dia(r.data_captura); if (d >= inicio && d <= fim) out.push(r); }
  return out;
}
// Períodos dentro da janela (histórico + mês anterior + atual) saem das bases guardadas.
const cobre = (inicio, fim) => inicio >= (mesesHistorico().at(-1)?.inicio ?? faixas().anterior.inicio) && fim <= faixas().atual.fim;

function alertasAtuais() {
  if (memo.has("alertas")) return memo.get("alertas");
  if (!baseAtual) return null;
  const hoje = new Date();
  const ini = new Date(hoje); ini.setDate(hoje.getDate() - ALERTA_DIAS);
  const r = escanearParados(linhasEntre(isoDate(ini), isoDate(hoje)), hoje, 15);
  memo.set("alertas", r);
  return r;
}

// Período cujos leads ainda estão vindo do Supremo. Com o limite de consultas, um
// mês inteiro leva mais de 1 h depois que o servidor reinicia: em vez de segurar a
// requisição (o navegador desiste antes e fica em "carregando"), a busca segue em
// segundo plano e o painel recebe na hora o andamento e a previsão.
class Preparando extends Error {
  constructor(faixasPendentes) {
    super("preparando");
    const o = orcamento(), lim = statusLimite();
    const partes = faixasPendentes.map((f) => ({ inicio: f.inicio, fim: f.fim, ...(andamentoPeriodo(f.inicio, f.fim) || { feitas: 0, total: null }) }));
    const conhecido = partes.every((p) => p.total);
    const espera = Math.max(0, paginasPendentes() - o.fichas) * o.intervaloSeg * 1000;
    const desde = lim.pausado ? lim.retomaEm : Date.now();
    this.info = { preparando: true, partes, previsao: conhecido ? new Date(desde + espera).toISOString() : null, pausadoAte: lim.pausado ? new Date(lim.retomaEm).toISOString() : null };
  }
}
function buscarAvulso(inicio, fim) {
  return umaVez(`avulso:${inicio}|${fim}`, async () => {
    const { rows } = await fetchLeadsPorPeriodo(TOKEN, inicio, fim);
    linhasAvulsas.set(`${inicio}|${fim}`, enxugar(rows));
    memo.clear();
  });
}

async function calcularRanking(inicio, fim) {
  const chave = `ranking:${inicio}|${fim}`;
  let data = memo.get(chave);
  if (!data) {
    let leadsPeriodo;
    const k = `${inicio}|${fim}`;
    if (cobre(inicio, fim)) {
      const f = faixas();
      const faltam = [];
      if (fim >= f.atual.inicio && !baseValida(baseAtual, f.atual)) faltam.push("atual");
      if (inicio < f.atual.inicio && fim >= f.anterior.inicio && !baseValida(baseAnterior, f.anterior)) faltam.push("anterior");
      const mesesFaltando = mesesHistorico().filter((x) => x.fim >= inicio && x.inicio <= fim && !historico.has(x.mes));
      if (faltam.length || mesesFaltando.length) {
        for (const q of faltam) buscarBase(q).catch(() => {});
        for (const x of mesesFaltando) buscarMes(x).catch(() => {});
        throw new Preparando([...faltam.map((q) => f[q]), ...mesesFaltando]);
      }
      leadsPeriodo = linhasEntre(inicio, fim);
    } else {
      // período fora das bases (raro): busca direta, com cache próprio
      const av = avulsos.get(k);
      if (av && !linhasAvulsas.has(k)) {
        if (!fresco(av, ANTERIOR_TTL)) buscarAvulso(inicio, fim).catch(() => {});
        return aplicarAlertas(av.data);
      }
      if (!linhasAvulsas.has(k)) {
        buscarAvulso(inicio, fim).catch(() => {});
        throw new Preparando([{ inicio, fim }]);
      }
      leadsPeriodo = linhasAvulsas.get(k);
    }
    // Sem a lista de vendidos (bloqueio no meio da busca), o ranking sai mesmo assim
    // com os leads já baixados; só as vendas ficam marcadas como indisponíveis.
    // O ranking não espera a lista: sai sem as vendas e a busca segue em segundo plano.
    let vendidos = vendidosCache ? vendidosCompletos() : null, semVendas = false;
    if (!vendidos) {
      buscarVendidosRecentes().catch(() => {});
      vendidos = []; semVendas = true;
    }
    data = agregar({ leadsPeriodo, vendidos, periodo: { inicio: new Date(`${inicio}T00:00:00`), fim: new Date(`${fim}T23:59:59`) }, agora: new Date() });
    data.geradoEm = new Date(baseAtual ? Math.max(baseAtual.ts, baseAtual.tsHoje || 0) : Date.now()).toISOString();
    data.vendasIndisponiveis = semVendas;
    if (semVendas) return aplicarAlertas(data); // não guarda: recalcula quando as vendas chegarem
    if (cobre(inicio, fim)) memo.set(chave, data);
    else { avulsos.set(k, { ts: Date.now(), data }); linhasAvulsas.delete(k); persistir(); }
  }
  return aplicarAlertas(data);
}

// Leads com situação "Venda" fora da etapa Vendido (e não perdidos), em toda a
// janela guardada: o corretor marcou a venda mas não concluiu no Supremo, então
// ela não conta no ranking. Aparece no painel para os gestores cobrarem.
function vendasARegistrar() {
  if (memo.has("vendasARegistrar")) return memo.get("vendasARegistrar");
  const vistos = new Set(), out = [];
  for (const b of [...historico.values(), baseAnterior, baseAtual]) if (b) for (const l of b.rows) {
    if (vistos.has(l.id)) continue;
    vistos.add(l.id);
    const etapa = String(l.etapa ?? "");
    if (nivelFunil(l) !== 4 || etapa === "4" || etapa === "5") continue;
    out.push({ id: l.id, lead: (l.nome_pessoa || "").trim() || "(sem nome)", corretor: (l.nome_corretor || "").trim(), captura: dia(l.data_captura), situacao: (l.nome_situacao || "").trim(), etapa: l.nome_etapa });
  }
  out.sort((a, b) => b.captura.localeCompare(a.captura));
  memo.set("vendasARegistrar", out);
  return out;
}

// Sobrepõe os leads parados (janela de ALERTA_DIAS dias) em qualquer período.
function aplicarAlertas(data) {
  data.vendasARegistrar = vendasARegistrar();
  const a = alertasAtuais();
  data.alertaJanelaDias = ALERTA_DIAS;
  data.alertasProntos = !!a;
  if (a) {
    data.alertas = a.alertas;
    data.resumo.parados15d = a.alertas.length;
    for (const c of data.corretores) { c.parados15d = a.porCorretor[c.nome] || 0; c.leadsJanelaParados = a.carteira?.[c.nome] || 0; }
  }
  return data;
}

// --- Evolução: semana e mês, atual x anterior (das mesmas bases) ---
function janelasEvolucao(hoje = new Date()) {
  const d = (base, dias) => { const x = new Date(base); x.setDate(x.getDate() + dias); return x; };
  const iniMes = new Date(hoje.getFullYear(), hoje.getMonth(), 1);
  const iniMesAnt = new Date(hoje.getFullYear(), hoje.getMonth() - 1, 1);
  const fimMesAnt = new Date(hoje.getFullYear(), hoje.getMonth() - 1,
    Math.min(hoje.getDate(), new Date(hoje.getFullYear(), hoje.getMonth(), 0).getDate()));
  return {
    semanaAtual: { inicio: isoDate(d(hoje, -6)), fim: isoDate(hoje) },
    semanaAnterior: { inicio: isoDate(d(hoje, -13)), fim: isoDate(d(hoje, -7)) },
    mesAtual: { inicio: isoDate(iniMes), fim: isoDate(hoje) },
    mesAnterior: { inicio: isoDate(iniMesAnt), fim: isoDate(fimMesAnt) },
  };
}
function evolucaoAtual() {
  if (memo.has("evolucao")) return memo.get("evolucao");
  if (!baseAtual || !baseAnterior || !vendidosCache) return null;
  const data = agregarEvolucao({ leads: [...baseAnterior.rows, ...baseAtual.rows], vendidos: vendidosCompletos(), janelas: janelasEvolucao() });
  data.geradoEm = new Date(Math.max(baseAtual.ts, baseAtual.tsHoje || 0)).toISOString();
  memo.set("evolucao", data);
  return data;
}

// --- Equipes (a API do Supremo nao tem equipe/gerente) ---
// Definidas em equipes.json (ou na env EQUIPES_JSON, que tem prioridade). Lido a
// cada requisicao, entao da pra editar sem reiniciar.
function lerEquipes() {
  try {
    const raw = process.env.EQUIPES_JSON || readFileSync(join(__dirname, "equipes.json"), "utf8");
    const lista = JSON.parse(raw);
    return Array.isArray(lista) ? lista.filter((e) => e && e.id && Array.isArray(e.corretores)) : [];
  } catch {
    return [];
  }
}

// --- static ---
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".ico": "image/x-icon",
};

function isoDate(d) {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

// --- Quem vê o quê ---
// Gerente: só os corretores da própria equipe. O score é calculado com a
// imobiliária inteira antes de filtrar, então a nota é a mesma que a TV mostra.
// A lista de campos do gerente é fechada de propósito: campo novo no ranking não
// vaza para ele sem alguém decidir.
const chaveNome = (s) => (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
function membrosDe(equipe) {
  const set = new Set((equipe?.corretores || []).map(chaveNome));
  return (nome) => set.has(chaveNome(nome));
}
function equipesPara(quem) {
  const todas = lerEquipes();
  return quem.papel === "gerente" ? todas.filter((e) => e.id === quem.equipe) : todas;
}
function rankingPara(data, quem) {
  const perfis = calcularPerfis(data.corretores);
  const corretores = data.corretores.map((c) => (perfis.has(c.nome) ? { ...c, ...perfis.get(c.nome) } : c));
  const equipes = equipesPara(quem);
  if (quem.papel !== "gerente") return { ...data, corretores, equipes, pesos: PESOS };
  const naEquipe = membrosDe(equipes[0]);
  const cs = corretores.filter((c) => naEquipe(c.nome));
  const alertas = (data.alertas || []).filter((a) => naEquipe(a.corretor));
  const leads = cs.reduce((s, c) => s + c.leads, 0), vendas = cs.reduce((s, c) => s + c.vendas, 0), vgv = cs.reduce((s, c) => s + c.vgv, 0);
  return {
    periodo: data.periodo, geradoEm: data.geradoEm, etapasFunil: data.etapasFunil,
    situacoesFunil: data.situacoesFunil, situacoesFora: data.situacoesFora,
    vendasIndisponiveis: data.vendasIndisponiveis, alertaJanelaDias: data.alertaJanelaDias, alertasProntos: data.alertasProntos,
    resumo: {
      leads, vendas, vgv, propostas: cs.reduce((s, c) => s + (c.propostas || 0), 0),
      ticketMedio: vendas ? Math.round(vgv / vendas) : 0,
      corretoresAtivos: cs.filter((c) => c.leads > 0).length,
      conversaoGeral: leads ? +(100 * vendas / leads).toFixed(1) : 0,
      parados15d: alertas.length,
    },
    corretores: cs, alertas,
    // só a soma da imobiliária (sem nomes): referência do "vs imobiliária" na aba Funil
    funilImobiliaria: data.corretores.filter((c) => c.funil).reduce((t, c) => t.map((v, i) => v + (c.funil[i] || 0)), [0, 0, 0, 0, 0]),
    vendasARegistrar: (data.vendasARegistrar || []).filter((v) => naEquipe(v.corretor)),
    equipes, pesos: PESOS,
  };
}
function evolucaoPara(data, quem) {
  if (quem.papel !== "gerente") return data;
  const naEquipe = membrosDe(equipesPara(quem)[0]);
  return { ...data, corretores: Object.fromEntries(Object.entries(data.corretores).filter(([nome]) => naEquipe(nome))) };
}
const json = (res, status, obj, extra = {}) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra });
  res.end(JSON.stringify(obj));
};
function lerCorpo(req, limite = 10_000) {
  return new Promise((ok, erro) => {
    let txt = "";
    req.on("data", (p) => { txt += p; if (txt.length > limite) { erro(new Error("corpo grande demais")); req.destroy(); } });
    req.on("end", () => ok(txt));
    req.on("error", erro);
  });
}
// Rotas que respondem sem login: o ping do cron-job.org (/api/status, sem dados
// de lead), o próprio login e os arquivos da página (código e imagens, sem dados).
const API_ABERTA = new Set(["/api/status", "/api/login", "/api/sair", "/api/eu"]);
const SO_ADMIN = new Set(["/api/diagnostico/vendas", "/api/diagnostico/base", "/api/resumo-propostas"]);

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const seguro = req.headers["x-forwarded-proto"] === "https";
    // IP para o freio de senha: o Render fica atrás do Cloudflare, que grava o IP real
    // em cf-connecting-ip (o visitante não consegue forjar). O x-forwarded-for pode
    // trazer valores do próprio visitante na frente, então vale o último.
    const ip = String(req.headers["cf-connecting-ip"] || String(req.headers["x-forwarded-for"] || "").split(",").pop().trim() || req.socket.remoteAddress || "");
    const quem = ACESSO ? sessao(ACESSO, req) : { papel: "admin", nome: null, equipe: null };

    if (url.pathname === "/api/eu") {
      if (!quem) return json(res, 401, { erro: "Entre com seu usuário e senha." });
      const eq = quem.equipe ? lerEquipes().find((e) => e.id === quem.equipe) : null;
      return json(res, 200, { ...quem, equipeNome: eq?.nome || null, loginAtivo: !!ACESSO });
    }
    if (url.pathname === "/api/login" && req.method === "POST") {
      if (!ACESSO) return json(res, 200, { ok: true });
      if (bloqueado(ip)) return json(res, 429, { erro: "Muitas tentativas. Espere 15 minutos e tente de novo." });
      let corpo = {};
      try { corpo = JSON.parse(await lerCorpo(req)); } catch {}
      const cookie = entrar(ACESSO, corpo, ip, seguro);
      if (!cookie) return json(res, 401, { erro: "Usuário ou senha incorretos." });
      return json(res, 200, { ok: true }, { "set-cookie": cookie });
    }
    if (url.pathname === "/api/sair" && req.method === "POST") {
      return json(res, 200, { ok: true }, { "set-cookie": cookieSair(seguro) });
    }
    if (url.pathname.startsWith("/tv/")) {
      const cookie = ACESSO && entrarTV(ACESSO, url.pathname.slice(4), seguro);
      if (!cookie) { res.writeHead(404); return res.end("Nao encontrado"); }
      res.writeHead(302, { location: "/", "set-cookie": cookie, "cache-control": "no-store" });
      return res.end();
    }
    if (url.pathname === "/login") {
      if (!ACESSO || quem) { res.writeHead(302, { location: "/" }); return res.end(); }
      res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
      return res.end(await readFile(join(__dirname, "public", "login.html")));
    }
    if (url.pathname.startsWith("/api/") && !API_ABERTA.has(url.pathname)) {
      if (!quem) return json(res, 401, { erro: "Entre com seu usuário e senha." });
      if (SO_ADMIN.has(url.pathname) && quem.papel !== "admin") return json(res, 403, { erro: "Sem acesso." });
    }
    if ((url.pathname === "/" || url.pathname === "/index.html") && !quem) {
      res.writeHead(302, { location: "/login", "cache-control": "no-store" });
      return res.end();
    }

    if (url.pathname === "/api/ranking") {
      const hoje = new Date();
      const inicioMes = new Date(hoje.getFullYear(), hoje.getMonth(), 1);
      const inicio = url.searchParams.get("inicio") || isoDate(inicioMes);
      let fim = url.searchParams.get("fim") || isoDate(hoje);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inicio) || !/^\d{4}-\d{2}-\d{2}$/.test(fim)) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ erro: "Datas invalidas. Use inicio e fim no formato YYYY-MM-DD." }));
      }
      // fim no futuro (ex.: o mês inteiro) vira hoje: assim o período cai nas bases
      // em vez de virar uma busca avulsa no Supremo
      if (fim > isoDate(hoje)) fim = isoDate(hoje);
      if (inicio > fim) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ erro: "A data de início é depois da data de fim." }));
      }
      let data;
      try {
        data = await calcularRanking(inicio, fim);
      } catch (e) {
        if (!(e instanceof Preparando)) throw e;
        res.writeHead(202, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify(e.info));
      }
      return json(res, 200, rankingPara(data, quem));
    }

    // Equipes vêm do equipes.json, sem consultar o Supremo: assim aparecem mesmo
    // quando a tela está usando dados guardados de antes das equipes existirem.
    if (url.pathname === "/api/status") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache" });
      return res.end(JSON.stringify(statusServidor(), null, 2));
    }

    // Diagnóstico das vendas nos leads guardados (sem consultar o Supremo e sem
    // nome ou telefone de cliente): quantos leads há em cada situação/etapa e quais
    // contam como Venda no funil sem estar na etapa Vendido.
    // Base bruta que o painel usa (mês atual, anterior e vendidos), sem nome e
    // telefone do cliente: serve para conferir as métricas por fora. Só admin.
    if (url.pathname === "/api/diagnostico/base") {
      const sem = (rows) => rows.map(({ nome_pessoa, telefone_pessoa, ...r }) => r);
      const b = (x) => x && { inicio: x.inicio, fim: x.fim, ts: x.ts, tsHoje: x.tsHoje, rows: sem(x.rows) };
      return json(res, 200, { agora: new Date().toISOString(), baseAtual: b(baseAtual), baseAnterior: b(baseAnterior),
        vendidosLista: vendidosCache && { ts: vendidosCache.ts, rows: sem(vendidosCache.rows) }, historico: [...historico.values()].map(b), vendidosCompletos: sem(vendidosCompletos()), alertaDias: ALERTA_DIAS });
    }
    if (url.pathname === "/api/diagnostico/vendas") {
      const vistos = new Set(), situacoes = new Map(), foraDaEtapa = [];
      for (const b of [...historico.values(), baseAnterior, baseAtual]) if (b) for (const l of b.rows) {
        if (vistos.has(l.id)) continue;
        vistos.add(l.id);
        const nivel = nivelFunil(l);
        const k = `${l.nome_situacao ?? ""}|${l.etapa ?? ""}|${l.nome_etapa ?? ""}`;
        const g = situacoes.get(k) || { situacao: l.nome_situacao, etapa: l.etapa, nomeEtapa: l.nome_etapa, nivel, qtd: 0 };
        g.qtd++; situacoes.set(k, g);
        if (nivel === 4 && String(l.etapa ?? "") !== "4") foraDaEtapa.push({ id: l.id, corretor: l.nome_corretor, situacao: l.nome_situacao, etapa: l.etapa, nomeEtapa: l.nome_etapa, captura: dia(l.data_captura), vendidoPerdido: dia(l.data_vendido_perdido), valorVendido: l.valor_vendido, motivoPerda: l.motivo_perda });
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      const naLista = new Set((vendidosCache?.rows || []).map((r) => String(r.id)));
      const desde = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
      const vendidosRecentes = vendidosCompletos().filter((l) => dia(l.data_captura) >= desde || dia(l.data_vendido_perdido) >= desde)
        .map((l) => ({ id: l.id, corretor: l.nome_corretor, captura: dia(l.data_captura), dataVenda: dia(l.data_vendido_perdido), valorVendido: l.valor_vendido, naListaDeVendidos: naLista.has(String(l.id)) }));
      return res.end(JSON.stringify({ leads: vistos.size, situacoes: [...situacoes.values()].sort((a, b) => b.qtd - a.qtd), vendaForaDaEtapa: foraDaEtapa, vendidosRecentes }));
    }

    if (url.pathname === "/api/equipes") {
      return json(res, 200, equipesPara(quem));
    }

    // Prévia do resumo semanal (o que entraria se fosse o primeiro resumo).
    // Não escreve nada no ClickUp.
    if (url.pathname === "/api/resumo-propostas") {
      if (!baseAtual) {
        res.writeHead(202, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ pendente: true }));
      }
      const r = calcularResumo(new Set());
      const formato = url.searchParams.get("formato");
      res.writeHead(200, { "content-type": `${formato === "texto" ? "text/plain" : "application/json"}; charset=utf-8`, "cache-control": "no-cache" });
      return res.end(formato === "texto" ? `${tituloResumo(r)}\n\n${textoResumo(r)}` : JSON.stringify(r));
    }

    if (url.pathname === "/api/evolucao") {
      // Sai das mesmas bases do ranking; enquanto o mês anterior não chegou, 202.
      const data = evolucaoAtual();
      if (!data) {
        res.writeHead(202, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ pendente: true }));
      }
      return json(res, 200, evolucaoPara(data, quem));
    }

    // static
    let p = url.pathname === "/" ? "/index.html" : url.pathname;
    const filePath = join(__dirname, "public", p);
    if (!filePath.startsWith(join(__dirname, "public"))) {
      res.writeHead(403); return res.end("Forbidden");
    }
    const buf = await readFile(filePath);
    res.writeHead(200, {
      "content-type": MIME[extname(filePath)] || "application/octet-stream",
      // Sempre revalida: garante que atualizações do painel apareçam sem cache preso.
      "cache-control": "no-cache, must-revalidate",
    });
    res.end(buf);
  } catch (err) {
    if (err?.code === "ENOENT") {
      res.writeHead(404); return res.end("Nao encontrado");
    }
    console.error("[erro]", err);
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ erro: "Falha ao consultar o Supremo CRM.", detalhe: String(err?.message || err) }));
  }
});


server.listen(PORT, async () => {
  console.log(`\n  Ranking de Corretores - Lion Negocios Imobiliarios`);
  console.log(`  Painel rodando em: http://localhost:${PORT}`);
  console.log(armazem ? "  armazém persistente: Render Key Value (KV_URL)" : "  armazém persistente: não configurado (defina KV_URL)");
  carregarCacheDisco();
  await carregarCacheKV();
  await carregarHistorico();
  // Renova o que estiver vencido agora e depois a cada 5 min (cada base só é
  // baixada de novo quando passa do seu prazo).
  renovar();
  setInterval(renovar, 5 * 60 * 1000);
  setInterval(manterAcordado, 10 * 60 * 1000);
  console.log("");
});
