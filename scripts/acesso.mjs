// Cadastro de acessos do painel (login dos gerentes e link da TV).
//
//   node scripts/acesso.mjs adicionar <usuario> <equipe|*> "<Nome>"   pede a senha e grava
//   node scripts/acesso.mjs remover <usuario>
//   node scripts/acesso.mjs listar
//   node scripts/acesso.mjs nova-tv                                   troca o link da TV
//   node scripts/acesso.mjs render                                    imprime o valor de ACESSO_JSON
//
// Grava em acesso.local.json (fora do git). A senha nunca é guardada: só o hash.
// Depois de mudar, cole a saída de "render" na variável ACESSO_JSON do serviço
// elite-lion no Render (Environment) e salve: o Render reinicia sozinho.
// <equipe> é o id do equipes.json (fenix, select, gideao300, surreal) ou * para ver todas.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { gerarHash } from "../src/acesso.mjs";

const raiz = fileURLToPath(new URL("..", import.meta.url));
const ARQ = join(raiz, "acesso.local.json");
const aleatorio = (n) => randomBytes(n).toString("base64url");

function ler() {
  if (existsSync(ARQ)) return JSON.parse(readFileSync(ARQ, "utf8"));
  return { segredo: aleatorio(48), tv: aleatorio(24), usuarios: [] };
}
const gravar = (cfg) => writeFileSync(ARQ, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });

// Lê a senha sem mostrar na tela (ou de ACESSO_SENHA, para testes).
function perguntarSenha(texto) {
  if (process.env.ACESSO_SENHA) return Promise.resolve(process.env.ACESSO_SENHA);
  return new Promise((ok) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(texto)) rl.output.write(s); };
    rl.question(texto, (r) => { rl.close(); process.stdout.write("\n"); ok(r); });
  });
}

const [cmd, ...args] = process.argv.slice(2);
const cfg = ler();
const equipes = JSON.parse(readFileSync(join(raiz, "equipes.json"), "utf8")).map((e) => e.id);

if (cmd === "adicionar") {
  const [usuario, equipe, nome] = args;
  if (!usuario || !equipe || !nome) throw new Error('Use: adicionar <usuario> <equipe|*> "<Nome>"');
  if (!/^[a-z0-9._-]{3,30}$/.test(usuario)) throw new Error("Usuário: 3 a 30 letras minúsculas, números, ponto, hífen ou _");
  if (equipe !== "*" && !equipes.includes(equipe)) throw new Error(`Equipe "${equipe}" não existe. Use: ${equipes.join(", ")} ou *`);
  const senha = await perguntarSenha(`Senha para ${usuario}: `);
  if (senha.length < 8) throw new Error("A senha precisa de pelo menos 8 caracteres.");
  if (!process.env.ACESSO_SENHA && (await perguntarSenha("Repita a senha: ")) !== senha) throw new Error("As senhas não conferem.");
  cfg.usuarios = cfg.usuarios.filter((u) => u.usuario !== usuario);
  cfg.usuarios.push({ usuario, nome, equipe, senha: gerarHash(senha) });
  gravar(cfg);
  console.log(`ok: ${usuario} (${nome}) · ${equipe === "*" ? "todas as equipes" : `equipe ${equipe}`}`);
} else if (cmd === "remover") {
  cfg.usuarios = cfg.usuarios.filter((u) => u.usuario !== args[0]);
  gravar(cfg);
  console.log(`ok: ${args[0]} removido`);
} else if (cmd === "listar") {
  for (const u of cfg.usuarios) console.log(`${u.usuario.padEnd(16)} ${u.equipe.padEnd(10)} ${u.nome}`);
  console.log(`\nlink da TV: /tv/${cfg.tv}`);
} else if (cmd === "nova-tv") {
  cfg.tv = aleatorio(24);
  gravar(cfg);
  console.log(`novo link da TV: /tv/${cfg.tv}  (o anterior para de funcionar quando o Render receber o novo ACESSO_JSON)`);
} else if (cmd === "render") {
  if (!existsSync(ARQ)) gravar(cfg);
  console.log(JSON.stringify(cfg));
} else {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(0, 12).join("\n"));
}
