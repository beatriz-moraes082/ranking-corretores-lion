// Login dos gerentes e link da TV.
//
// Tudo vem de UMA variável de ambiente, ACESSO_JSON (no Render, como segredo; o
// repositório é público, então nada disso vai para o GitHub). Localmente, também
// lê o arquivo acesso.local.json (ignorado pelo git), criado pelo script
// scripts/acesso.mjs. Formato:
//   {
//     "segredo": "<aleatório, assina os cookies de sessão>",
//     "tv": "<chave aleatória do link da TV: /tv/<chave>>",
//     "usuarios": [
//       { "usuario": "glacia", "nome": "Glacia", "equipe": "fenix", "senha": "scrypt$<sal>$<hash>" },
//       { "usuario": "trilha", "nome": "Trilha", "equipe": "*", "senha": "..." }
//     ]
//   }
// equipe "*" = vê todas as equipes (Trilha, direção da Lion).
//
// Sem ACESSO_JSON (e sem o arquivo local) o login fica DESLIGADO e o painel
// funciona aberto como antes. Assim dá pra publicar o código antes de cadastrar
// as senhas no Render.

import { scryptSync, randomBytes, timingSafeEqual, createHmac } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const COOKIE = "el_sessao";
const DIAS_USUARIO = 30;
const DIAS_TV = 400; // o máximo que os navegadores aceitam para um cookie

export function lerAcesso(dir) {
  let raw = process.env.ACESSO_JSON;
  if (!raw) {
    const arq = join(dir, "acesso.local.json");
    if (existsSync(arq)) raw = readFileSync(arq, "utf8");
  }
  if (!raw) return null;
  const cfg = JSON.parse(raw); // JSON inválido derruba o servidor de propósito: melhor que abrir os dados
  if (!cfg.segredo || cfg.segredo.length < 32) throw new Error("ACESSO_JSON sem 'segredo' (mínimo 32 caracteres)");
  if (!Array.isArray(cfg.usuarios)) throw new Error("ACESSO_JSON sem a lista 'usuarios'");
  return cfg;
}

// --- senhas ---
export function gerarHash(senha) {
  const sal = randomBytes(16).toString("base64url");
  const hash = scryptSync(senha, sal, 32).toString("base64url");
  return `scrypt$${sal}$${hash}`;
}
function confere(senha, guardado) {
  const [tipo, sal, hash] = String(guardado || "").split("$");
  if (tipo !== "scrypt" || !sal || !hash) return false;
  const esperado = Buffer.from(hash, "base64url");
  const calc = scryptSync(String(senha), sal, esperado.length);
  return calc.length === esperado.length && timingSafeEqual(calc, esperado);
}

// --- cookie assinado: base64url(json).assinatura ---
const assinar = (cfg, txt) => createHmac("sha256", cfg.segredo).update(txt).digest("base64url");
// "versão" do usuário: muda quando a senha muda, e derruba as sessões antigas dele
const versao = (cfg, txt) => assinar(cfg, `v|${txt}`).slice(0, 12);

function cookieSessao(cfg, dados, dias, seguro) {
  const corpo = Buffer.from(JSON.stringify({ ...dados, exp: Date.now() + dias * 864e5 })).toString("base64url");
  return `${COOKIE}=${corpo}.${assinar(cfg, corpo)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${dias * 86400}${seguro ? "; Secure" : ""}`;
}
export const cookieSair = (seguro) => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${seguro ? "; Secure" : ""}`;

function lerCookie(req) {
  const m = (req.headers.cookie || "").split(/;\s*/).find((p) => p.startsWith(`${COOKIE}=`));
  return m ? m.slice(COOKIE.length + 1) : null;
}

// Quem está pedindo: { papel: "admin" | "gerente" | "tv", nome, equipe } ou null.
export function sessao(cfg, req) {
  const v = lerCookie(req);
  if (!v) return null;
  const [corpo, sig] = v.split(".");
  if (!corpo || !sig) return null;
  const a = Buffer.from(assinar(cfg, corpo)), b = Buffer.from(sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let d;
  try { d = JSON.parse(Buffer.from(corpo, "base64url").toString()); } catch { return null; }
  if (!d.exp || d.exp < Date.now()) return null;
  if (d.tv) return cfg.tv && d.v === versao(cfg, cfg.tv) ? { papel: "tv", nome: "TV", equipe: null } : null;
  // confere a cada pedido: usuário removido ou senha trocada perde o acesso na hora
  const u = cfg.usuarios.find((x) => x.usuario === d.u);
  if (!u || d.v !== versao(cfg, u.senha)) return null;
  return u.equipe === "*" ? { papel: "admin", nome: u.nome, equipe: null } : { papel: "gerente", nome: u.nome, equipe: u.equipe };
}

// --- login, com freio contra tentativa de senha (por IP) ---
const tentativas = new Map(); // ip -> { n, desde }
const LIMITE = 10, JANELA = 15 * 60 * 1000;
export function bloqueado(ip) {
  const t = tentativas.get(ip);
  if (!t || Date.now() - t.desde > JANELA) return false;
  return t.n >= LIMITE;
}
function falhou(ip) {
  const t = tentativas.get(ip);
  if (!t || Date.now() - t.desde > JANELA) tentativas.set(ip, { n: 1, desde: Date.now() });
  else t.n++;
}

export function entrar(cfg, { usuario, senha }, ip, seguro) {
  const nome = String(usuario || "").trim().toLowerCase();
  const u = cfg.usuarios.find((x) => x.usuario === nome);
  // confere a senha mesmo sem usuário, para a resposta levar o mesmo tempo
  const ok = confere(senha, u ? u.senha : "scrypt$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA") && !!u;
  if (!ok) { falhou(ip); return null; }
  tentativas.delete(ip);
  return cookieSessao(cfg, { u: u.usuario, v: versao(cfg, u.senha) }, DIAS_USUARIO, seguro);
}

// Link da TV: /tv/<chave> grava o cookie da TV naquele navegador.
export function entrarTV(cfg, chave, seguro) {
  if (!cfg.tv || !chave) return null;
  const a = Buffer.from(String(cfg.tv)), b = Buffer.from(String(chave));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return cookieSessao(cfg, { tv: 1, v: versao(cfg, cfg.tv) }, DIAS_TV, seguro);
}
