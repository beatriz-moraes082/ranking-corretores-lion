// Agregacao dos leads brutos do Supremo em metricas de ranking e analises.

const DIA_MS = 24 * 60 * 60 * 1000;

// "Corretores" que na verdade sao buckets do sistema, nao pessoas.
const PSEUDO = new Set(["DESCARTE", "(sem corretor)", "SEM CORRETOR"]);

function parseData(s) {
  if (!s) return null;
  // formatos: "2026-08-06 13:54:00" ou "2026-08-06"
  const iso = s.includes(" ") ? s.replace(" ", "T") : `${s}T00:00:00`;
  const d = new Date(iso);
  return isNaN(d) ? null : d;
}

// YYYY-MM-DD no fuso local (toISOString daria o dia seguinte para 23:59 em UTC-3)
function dataLocal(d) {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function nomeLimpo(s) {
  return (s || "").trim();
}

// Pessoas que a Lion pediu para tirar do painel (os leads delas seguem no total
// da imobiliária, como os leads sem corretor). Nome sem acento e em minúsculas.
const FORA_DO_PAINEL = new Set([
  "adriano de souza aleixo", // pedido em 30/11/2026
]);

function ehPseudo(nome) {
  return !nome || PSEUDO.has(nome.toUpperCase()) || FORA_DO_PAINEL.has(semAcento(nome).replace(/\s+/g, " "));
}

// Lead perdido como "Lead Duplicado": é o mesmo cliente entrando de novo (outro
// formulário ou portal). Fica fora de volume, conversão e funil, senão o corretor
// que recebe muito duplicado parece converter menos. Continua nos motivos de perda.
export function ehRetrabalho(l) {
  return situacaoSupremo(l) === "Retrabalho";
}

export function ehDuplicado(l) {
  return String(l.etapa ?? "") === "5" && semAcento(l.motivo_perda) === "lead duplicado";
}

function mediana(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function dentro(d, ini, fim) {
  if (!d) return false;
  return d >= ini && d <= fim;
}

// --- Funil do corretor ---
// Comeca em Qualificado: Lead -> Qualificado e do pre-atendimento (recepcao), entao
// todo lead que chegou ao corretor ja conta como Qualificado. As demais etapas vem
// da "situacao" atual do lead no Supremo (a API nao guarda historico). Etapa pulada
// conta como passada: um lead em Visita conta tambem em Agendamento/Credito. Lead
// perdido conta ate a situacao em que foi perdido.
export const ETAPAS_FUNIL = ["Qualificado", "Agendamento/Crédito", "Visita", "Proposta", "Venda"];

function semAcento(s) {
  return (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();
}

// Indice (0..4) da etapa mais avancada que o lead alcancou.
export function nivelFunil(l) {
  if (String(l.etapa ?? "") === "4") return 4;
  const s = semAcento(l.nome_situacao);
  if (s.startsWith("venda")) return 4;
  if (s.includes("proposta")) return 3;
  if (s.includes("visita")) return 2;
  if (s.includes("agendamento") || s.includes("credito")) return 1;
  return 0;
}

// --- Funil igual ao Supremo (09/12/2026) ---
// Colunas = situações do Supremo, com os mesmos nomes e na ordem do atendimento.
// Cada lead conta numa coluna só: a situação em que ele está agora (a API não
// guarda histórico). Lead vendido (etapa 4) conta em Venda. Lead perdido (etapa 5)
// sai do funil e conta em "Perdido". Retrabalho e Descarte ficam fora da conta.
// Situação nova que aparecer no Supremo entra com o nome que vier de lá.
export const SITUACOES_FUNIL = ["Novo Lead", "Falar com equipe", "Análise/Agendamento", "Visita", "Proposta", "Venda"];
export const SITUACOES_FORA = ["Retrabalho", "Descarte", "Sem situação"];
const NOMES_SITUACAO = new Map([...SITUACOES_FUNIL, ...SITUACOES_FORA].map((n) => [semAcento(n), n]));
export function situacaoSupremo(l) {
  const etapa = String(l.etapa ?? "");
  if (etapa === "5") return "Perdido";
  if (etapa === "4") return "Venda";
  const bruto = String(l.nome_situacao || "").replace(/\s+/g, " ").trim();
  if (!bruto) return "Sem situação";
  return NOMES_SITUACAO.get(semAcento(bruto)) || bruto;
}

const funilVazio = () => ETAPAS_FUNIL.map(() => 0);
function somarNoFunil(funil, nivel) {
  for (let i = 0; i <= nivel; i++) funil[i]++;
}

// Varredura independente de leads ATIVOS parados ha mais de `diasLimite` dias
// (sem movimentacao de etapa). Usada para o alerta global, que nao depende do
// periodo selecionado no painel. Retorna a lista + contagem por corretor.
export function escanearParados(leads, agora, diasLimite = 15) {
  const alertas = [];
  const porCorretor = new Map();
  // Carteira na mesma janela dos parados (sem duplicados): é o denominador da
  // consistência. Antes dividia pelos leads do período escolhido, que é outra
  // janela, e quem recebeu pouco no mês ficava com mais parados que leads.
  const carteira = new Map();
  for (const l of leads) {
    const corretor = nomeLimpo(l.nome_corretor);
    // Retrabalho é da equipe de suporte desde 12/2026 (reunião de 09/12): não entra
    // nos parados nem na carteira do corretor.
    if (ehPseudo(corretor) || ehRetrabalho(l)) continue;
    if (!ehDuplicado(l)) carteira.set(corretor, (carteira.get(corretor) || 0) + 1);
    if ((l.nome_status || "").toUpperCase() !== "ATIVO") continue;
    const ult = [
      parseData(l.data_ultima_interacao),
      parseData(l.data_com_corretor),
      parseData(l.data_qualificado),
      parseData(l.data_captura),
    ].filter(Boolean).sort((a, b) => b - a)[0];
    if (!ult) continue;
    const diasParado = Math.floor((agora - ult) / DIA_MS);
    if (diasParado <= diasLimite) continue;
    porCorretor.set(corretor, (porCorretor.get(corretor) || 0) + 1);
    alertas.push({
      lead: l.nome_pessoa || "(sem nome)",
      telefone: l.telefone_pessoa || null,
      corretor,
      etapa: l.nome_etapa,
      situacao: l.nome_situacao,
      etapaFunil: ETAPAS_FUNIL[nivelFunil(l)],
      situacaoFunil: situacaoSupremo(l),
      diasParado,
      desde: l.data_ultima_interacao || l.data_com_corretor || l.data_qualificado || l.data_captura,
    });
  }
  alertas.sort((a, b) => b.diasParado - a.diasParado);
  return { alertas, porCorretor: Object.fromEntries(porCorretor), carteira: Object.fromEntries(carteira) };
}

// Entrada:
//   leadsPeriodo: leads capturados no periodo (filtro data_captura)
//   vendidos: TODOS os leads etapa 4 (filtramos por data da venda no periodo)
//   periodo: { inicio: Date, fim: Date }
//   agora: Date (referencia para o alerta de dias parado)
export function agregar({ leadsPeriodo, vendidos, periodo, agora }) {
  const { inicio, fim } = periodo;
  const corretores = new Map();
  const qualificadores = new Map();
  const origens = new Map();
  const motivos = new Map();
  const funil = { novos: 0, comCorretor: 0, vendidos: 0, perdidos: 0 };
  const capturaPorDia = new Map();
  const alertas = [];

  const getC = (nome) => {
    if (!corretores.has(nome))
      corretores.set(nome, {
        nome, leads: 0, movimentados: 0, vendas: 0, vgv: 0,
        perdidos: 0, ativos: 0, parados15d: 0, retrabalho: 0, tempoQualifMin: [], funil: funilVazio(), situacoes: {},
      });
    return corretores.get(nome);
  };
  const getQ = (nome) => {
    if (!qualificadores.has(nome))
      qualificadores.set(nome, { nome, leads: 0, qualificados: 0, tempoQualifMin: [], vendas: 0 });
    return qualificadores.get(nome);
  };

  // --- Leads do periodo (volume, movimentacao, velocidade, funil, perdas, alertas) ---
  let duplicados = 0;
  for (const l of leadsPeriodo) {
    if (ehDuplicado(l)) {
      duplicados++;
      motivos.set(l.motivo_perda, (motivos.get(l.motivo_perda) || 0) + 1);
      continue;
    }
    const corretor = nomeLimpo(l.nome_corretor);
    const qualificador = nomeLimpo(l.nome_qualificador);
    const etapa = String(l.etapa ?? "");
    const status = (l.nome_status || "").toUpperCase();
    const dCaptura = parseData(l.data_captura);
    const dQualif = parseData(l.data_qualificado);
    const dCorretor = parseData(l.data_com_corretor);
    const dInteracao = parseData(l.data_ultima_interacao);

    // Funil (por etapa)
    if (etapa === "1") funil.novos++;
    else if (etapa === "4") funil.vendidos++;
    else if (etapa === "5") funil.perdidos++;
    else funil.comCorretor++;

    // Captura por dia (evolucao temporal)
    if (dCaptura) {
      const key = l.data_captura.slice(0, 10);
      capturaPorDia.set(key, (capturaPorDia.get(key) || 0) + 1);
    }

    // Origem
    const origem = nomeLimpo(l.nome_origem) || "(sem origem)";
    if (!origens.has(origem)) origens.set(origem, { nome: origem, leads: 0, vendas: 0 });
    origens.get(origem).leads++;

    // Motivo de perda
    if (etapa === "5" && l.motivo_perda) {
      motivos.set(l.motivo_perda, (motivos.get(l.motivo_perda) || 0) + 1);
    }

    // Metricas por corretor (ignora buckets do sistema)
    if (!ehPseudo(corretor)) {
      const c = getC(corretor);
      const sit = situacaoSupremo(l);
      c.situacoes[sit] = (c.situacoes[sit] || 0) + 1;
      // Retrabalho: a cadência é da equipe de suporte (reunião de 09/12/2026). O lead
      // aparece em "Fora do funil", mas não conta nos leads, conversão, funil nem
      // parados do corretor.
      if (sit === "Retrabalho") c.retrabalho++;
      else {
      c.leads++;
      somarNoFunil(c.funil, nivelFunil(l));
      if (etapa === "5") c.perdidos++;
      // "movimentado" = saiu de LEADS NOVOS (foi trabalhado)
      if (etapa !== "1") c.movimentados++;
      // velocidade de qualificacao: captura -> qualificado
      if (dCaptura && dQualif) {
        const min = (dQualif - dCaptura) / 60000;
        if (min >= 0 && min < 30 * 24 * 60) c.tempoQualifMin.push(min);
      }
      // ativos e alerta de parado
      if (status === "ATIVO") {
        c.ativos++;
        const ult = [dInteracao, dCorretor, dQualif, dCaptura].filter(Boolean).sort((a, b) => b - a)[0];
        if (ult) {
          const diasParado = Math.floor((agora - ult) / DIA_MS);
          if (diasParado > 15) {
            c.parados15d++;
            alertas.push({
              lead: l.nome_pessoa || "(sem nome)",
              telefone: l.telefone_pessoa || null,
              corretor,
              etapa: l.nome_etapa,
              situacao: l.nome_situacao,
              etapaFunil: ETAPAS_FUNIL[nivelFunil(l)],
              situacaoFunil: situacaoSupremo(l),
              diasParado,
              desde: (ult === dInteracao && l.data_ultima_interacao) || l.data_com_corretor || l.data_qualificado || l.data_captura,
            });
          }
        }
      }
      }
    }

    // Metricas por qualificador
    if (!ehPseudo(qualificador)) {
      const q = getQ(qualificador);
      q.leads++;
      if (dQualif) q.qualificados++;
      if (dCaptura && dQualif) {
        const min = (dQualif - dCaptura) / 60000;
        if (min >= 0 && min < 30 * 24 * 60) q.tempoQualifMin.push(min);
      }
    }
  }

  // --- Vendas: filtra etapa 4 pela DATA DA VENDA (data_vendido_perdido) dentro do periodo ---
  for (const v of vendidos) {
    const dVenda = parseData(v.data_vendido_perdido);
    if (!dentro(dVenda, inicio, fim)) continue;
    const valor = Number(v.valor_vendido) || 0;
    const corretor = nomeLimpo(v.nome_corretor);
    const qualificador = nomeLimpo(v.nome_qualificador);
    const origem = nomeLimpo(v.nome_origem) || "(sem origem)";

    if (!ehPseudo(corretor)) {
      const c = getC(corretor);
      c.vendas++;
      c.vgv += valor;
    }
    if (!ehPseudo(qualificador)) getQ(qualificador).vendas++;
    if (!origens.has(origem)) origens.set(origem, { nome: origem, leads: 0, vendas: 0 });
    origens.get(origem).vendas++;
  }

  // --- Finaliza corretores ---
  const listaCorretores = [...corretores.values()].map((c) => {
    const tqMed = mediana(c.tempoQualifMin);
    return {
      nome: c.nome,
      leads: c.leads,
      movimentados: c.movimentados,
      vendas: c.vendas,
      vgv: Math.round(c.vgv),
      ticketMedio: c.vendas ? Math.round(c.vgv / c.vendas) : 0,
      conversao: c.leads ? +(100 * c.vendas / c.leads).toFixed(1) : 0,
      perdidos: c.perdidos,
      ativos: c.ativos,
      parados15d: c.parados15d,
      tempoQualifHoras: tqMed != null ? +(tqMed / 60).toFixed(1) : null,
      // funil da coorte (leads recebidos no periodo): [Qualificado, Agend/Credito, Visita, Proposta, Venda]
      funil: c.funil,
      propostas: c.funil[3],
      // chegaram em Análise/Agendamento (ou foram além): entra no score desde 09/12/2026
      analises: c.funil[1],
      // onde estão agora os leads recebidos no período, por situação do Supremo
      situacoes: c.situacoes,
      retrabalho: c.retrabalho,
    };
  });

  const listaQualificadores = [...qualificadores.values()].map((q) => {
    const tqMed = mediana(q.tempoQualifMin);
    return {
      nome: q.nome,
      leads: q.leads,
      qualificados: q.qualificados,
      vendas: q.vendas,
      tempoQualifHoras: tqMed != null ? +(tqMed / 60).toFixed(1) : null,
    };
  });

  const listaOrigens = [...origens.values()]
    .map((o) => ({ ...o, conversao: o.leads ? +(100 * o.vendas / o.leads).toFixed(1) : 0 }))
    .sort((a, b) => b.leads - a.leads);

  const listaMotivos = [...motivos.entries()]
    .map(([motivo, qtd]) => ({ motivo, qtd }))
    .sort((a, b) => b.qtd - a.qtd);

  const evolucao = [...capturaPorDia.entries()]
    .map(([dia, qtd]) => ({ dia, qtd }))
    .sort((a, b) => a.dia.localeCompare(b.dia));

  alertas.sort((a, b) => b.diasParado - a.diasParado);

  const totalVendas = listaCorretores.reduce((s, c) => s + c.vendas, 0);
  const totalVgv = listaCorretores.reduce((s, c) => s + c.vgv, 0);

  return {
    periodo: {
      inicio: dataLocal(inicio),
      fim: dataLocal(fim),
    },
    resumo: {
      leads: leadsPeriodo.length - duplicados,
      duplicados,
      vendas: totalVendas,
      vgv: totalVgv,
      ticketMedio: totalVendas ? Math.round(totalVgv / totalVendas) : 0,
      corretoresAtivos: listaCorretores.filter((c) => c.leads > 0).length,
      parados15d: alertas.length,
      conversaoGeral: leadsPeriodo.length - duplicados ? +(100 * totalVendas / (leadsPeriodo.length - duplicados)).toFixed(1) : 0,
    },
    etapasFunil: ETAPAS_FUNIL,
    situacoesFunil: SITUACOES_FUNIL,
    situacoesFora: SITUACOES_FORA,
    corretores: listaCorretores,
    qualificadores: listaQualificadores,
    origens: listaOrigens,
    motivosPerda: listaMotivos,
    funil,
    evolucao,
    alertas,
  };
}

// Evolucao: compara janelas fixas (semana e mes, atual x anterior) por corretor.
// Entrada: leads capturados cobrindo todas as janelas + todos os vendidos.
// Por janela e corretor: funil da coorte (leads capturados na janela) e vendas
// fechadas na janela (pela data da venda, igual ao ranking).
export function agregarEvolucao({ leads, vendidos, janelas }) {
  const lim = Object.fromEntries(Object.entries(janelas).map(([k, j]) => [k, {
    ini: new Date(`${j.inicio}T00:00:00`), fim: new Date(`${j.fim}T23:59:59`),
  }]));
  const corretores = {};
  const getC = (nome) => (corretores[nome] ||= Object.fromEntries(
    Object.keys(janelas).map((k) => [k, { funil: funilVazio(), vendas: 0, vgv: 0 }])
  ));

  for (const l of leads) {
    const corretor = nomeLimpo(l.nome_corretor);
    if (ehPseudo(corretor) || ehDuplicado(l) || ehRetrabalho(l)) continue;
    const d = parseData(l.data_captura);
    const nivel = nivelFunil(l);
    for (const [k, { ini, fim }] of Object.entries(lim)) {
      if (dentro(d, ini, fim)) somarNoFunil(getC(corretor)[k].funil, nivel);
    }
  }
  for (const v of vendidos) {
    const corretor = nomeLimpo(v.nome_corretor);
    if (ehPseudo(corretor)) continue;
    const d = parseData(v.data_vendido_perdido);
    for (const [k, { ini, fim }] of Object.entries(lim)) {
      if (!dentro(d, ini, fim)) continue;
      const j = getC(corretor)[k];
      j.vendas++;
      j.vgv += Number(v.valor_vendido) || 0;
    }
  }
  return { etapasFunil: ETAPAS_FUNIL, janelas, corretores };
}
