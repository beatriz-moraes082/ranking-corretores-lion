// Score de Performance e dimensões do radar, calculados no servidor.
// Ficam aqui (e não só no navegador) porque o gerente recebe apenas os corretores
// da própria equipe, mas a nota é relativa à imobiliária inteira: precisa ser
// calculada antes de filtrar. Mesma regra que estava em public/app.js.
//
// Cada dimensão vira 0-100 entre os corretores com lead no período (o melhor do
// grupo = 100, o pior = 0). Score = soma ponderada de vendas, análises de crédito,
// conversão e consistência. Volume e movimentação ficam só no radar.
// O 1º contato saiu (09/12/2026): media a passagem de etapa, não o contato real.

export const DIMS = {
  volume: (c) => c.leads,
  vendas: (c) => c.vendas,
  conversao: (c) => c.conversao,
  mov: (c) => (c.leads ? c.movimentados / c.leads : 0),
  // parados ÷ leads do corretor na mesma janela dos parados (últimos 45 dias), desde 09/12/2026
  consist: (c) => (c.leadsJanelaParados ? -(c.parados15d / c.leadsJanelaParados) : c.leads ? -(c.parados15d / c.leads) : 0),
  propostas: (c) => c.propostas || 0,
  analises: (c) => c.analises ?? c.funil?.[1] ?? 0,
};
// Análises de crédito no lugar de Propostas desde 09/12/2026: quase nenhum corretor registra
// proposta no Supremo (dez: 2 de 42), e a análise conta o lead que chegou nela ou foi além.
export const PESOS = { vendas: 0.35, analises: 0.3, conversao: 0.2, consist: 0.15 };

// Devolve um Map nome -> { dims, score } para os corretores com lead no período.
export function calcularPerfis(corretores) {
  const cohort = corretores.filter((c) => c.leads > 0);
  const out = new Map();
  if (!cohort.length) return out;
  const stats = {};
  for (const [k, raw] of Object.entries(DIMS)) {
    const vals = cohort.map(raw).filter((v) => v != null);
    stats[k] = { min: Math.min(...vals), max: Math.max(...vals) };
  }
  const norm = (k, c) => {
    let v = DIMS[k](c);
    const { min, max } = stats[k];
    if (v == null) v = min;
    if (max === min) return 50;
    return Math.round(((v - min) / (max - min)) * 100);
  };
  for (const c of cohort) {
    const dims = {};
    for (const k of Object.keys(DIMS)) dims[k] = norm(k, c);
    const score = Math.round(Object.entries(PESOS).reduce((s, [k, p]) => s + dims[k] * p, 0));
    out.set(c.nome, { dims, score });
  }
  return out;
}
