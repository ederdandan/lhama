# LHAMA — Jogo de Cartas Oficial

Jogo de cartas Lhama (estilo Llama): descarte carta igual ou a próxima
(6 → Lhama → 1), fuja da Lhama de 10 pontos. Fim aos 40 pts (25 no Turbo),
vence quem tem menos pontos.

**Jogar:** https://ederdandan.github.io/lhama/

## Modos
- **Solo** contra bots (Fácil / Médio / Difícil)
- **Passa e Joga** — 2 a 4 pessoas no mesmo aparelho, com cortina de sigilo
- **Online P2P** — cada um no seu celular, sala com código de 4 dígitos,
  link `?room=ABCD` (o antigo `?sala=` também funciona) ou QR Code

## Regras da casa (opcionais, no menu)
- Modo Turbo (fim aos 25 pts)
- Dupla Queda (baixar 2 cartas iguais juntas)
- Troca de Chapéu (Lhama sobre Lhama troca 1 carta)

## Tecnologia
- PWA instalável (manifest + Service Worker `lhama-v2`)
- Multiplayer P2P com o motor [motor-salas-p2p](https://github.com/ederdandan/motor-salas-p2p)
  v0.1.2 (`room-net.js` vendored): heartbeat, rejoin, migração de anfitrião,
  bot-proxy para quem cai, ações idempotentes por valor da carta.
  Jogo entre amigos, sem anti-cheat — o estado inteiro viaja entre os aparelhos.
- Integrado ao [Game Center](https://ederdandan.github.io/game-center/):
  perfil único via ponte SSO (`#gc_profile=`), chave `lhama_oficial_profile_v3`.
