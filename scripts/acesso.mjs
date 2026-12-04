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

// Lê a senha sem mostrar o que foi digitado: aparece um * por letra, para a pessoa
// ver que está digitando. Enter confirma, Backspace apaga, Ctrl-C cancela.
// (ACESSO_SENHA substitui a pergunta, só para testes.)
function perguntarSenha(texto) {
  if (process.env.ACESSO_SENHA) return Promise.resolve(process.env.ACESSO_SENHA);
  const entrada = process.stdin;
  if (!entrada.isTTY) throw new Error("Rode este comando num terminal (ele precisa ler a senha do teclado).");
  return new Promise((ok) => {
    let senha = "";
    process.stdout.write(texto);
    entrada.setRawMode(true);
    entrada.resume();
    entrada.setEncoding("utf8");
    const tecla = (dados) => {
      for (const ch of dados) {
        if (ch === "\r" || ch === "\n") {
          entrada.setRawMode(false); entrada.pause(); entrada.removeListener("data", tecla);
          process.stdout.write("\n");
          return ok(senha);
        }
        if (ch === "\u0003") { process.stdout.write("\ncancelado\n"); process.exit(130); }
        if (ch === "\u007f" || ch === "\b") {
          if (senha.length) { senha = senha.slice(0, -1); process.stdout.write("\b \b"); }
          continue;
        }
        if (ch < " ") continue; // outras teclas de controle
        senha += ch;
        process.stdout.write("*");
      }
    };
    entrada.on("data", tecla);
  });
}

// Pede a senha até vir uma válida e repetida igual (não sai do programa por engano).
async function lerSenhaNova(usuario) {
  for (;;) {
    const senha = await perguntarSenha(`Senha para ${usuario}: `);
    if (senha.length < 8) { console.log("  A senha precisa de pelo menos 8 caracteres. Tente de novo.\n"); continue; }
    if (process.env.ACESSO_SENHA) return senha;
    if ((await perguntarSenha("Repita a senha: ")) !== senha) { console.log("  As duas não ficaram iguais. Tente de novo.\n"); continue; }
    return senha;
  }
}

const [cmd, ...args] = process.argv.slice(2);
const cfg = ler();
const equipes = JSON.parse(readFileSync(join(raiz, "equipes.json"), "utf8")).map((e) => e.id);

if (cmd === "adicionar") {
  const [usuario, equipe, nome] = args;
  if (!usuario || !equipe || !nome) throw new Error('Use: adicionar <usuario> <equipe|*> "<Nome>"');
  if (!/^[a-z0-9._-]{3,30}$/.test(usuario)) throw new Error("Usuário: 3 a 30 letras minúsculas, números, ponto, hífen ou _");
  if (equipe !== "*" && !equipes.includes(equipe)) throw new Error(`Equipe "${equipe}" não existe. Use: ${equipes.join(", ")} ou *`);
  console.log(`\n== ${nome} (${equipe === "*" ? "todas as equipes" : `equipe ${equipe}`}) ==`);
  const senha = await lerSenhaNova(usuario);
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
