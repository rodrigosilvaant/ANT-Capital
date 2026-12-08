// api/radar.js — Radar de Clientes (só para o consultor)
//
// GET /api/radar (com login de consultor) → lista de clientes, do mais urgente
// ao mais tranquilo, com motivos, ação sugerida e mensagem pronta para o WhatsApp.
//
// • Os dados vêm de _radar_dados: cada cliente traz SOMENTE as áreas que autorizou,
//   e a leitura fica registrada no histórico de acessos do cliente (1x por dia).
// • Os cálculos são os do _motor.js (mesmo card "Seu planejador" do cliente).

import motor from './_motor.js';

const SUPA_URL = process.env.SUPABASE_URL;
const SUPA_KEY = process.env.SUPABASE_SERVICE_KEY;

const DIAS_VERMELHO = 21;   // sem lançar há 21+ dias → Agir agora
const DIAS_AMARELO = 8;     // 8 a 20 dias → Acompanhar

async function usuarioDoToken(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const r = await fetch(`${SUPA_URL}/auth/v1/user`, { headers: { apikey: SUPA_KEY, Authorization: `Bearer ${token}` } });
  return r.ok ? r.json() : null;
}

async function ehConsultor(userId) {
  const r = await fetch(`${SUPA_URL}/rest/v1/profiles?select=role&id=eq.${encodeURIComponent(userId)}`, {
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` } });
  if (!r.ok) return false;
  const p = await r.json();
  return p[0]?.role === 'consultor';
}

async function radarDados(consultorId) {
  const r = await fetch(`${SUPA_URL}/rest/v1/rpc/_radar_dados`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` },
    body: JSON.stringify({ p_consultor_id: consultorId })
  });
  if (!r.ok) throw new Error('[radar] Falha ao carregar dados: ' + (await r.text()));
  return r.json();
}

const primeiroNome = n => String(n || '').trim().split(/\s+/)[0] || '';
const diasDesde = (iso, agora) => iso ? Math.floor((agora - new Date(iso).getTime()) / 86400000) : null;
const juntar = lista => lista.length <= 1 ? (lista[0] || '') : lista.slice(0, -1).join(', ') + ' e ' + lista[lista.length - 1];

// Área necessária para cada tipo de alerta do motor
const AREA_ALERTA = { contas_atrasadas: ['contas_pagar'], projecao: ['lancamentos'], tendencia: ['lancamentos'],
  orcamento: ['lancamentos', 'metas'], dividas: ['lancamentos', 'dividas'], reserva: ['lancamentos'],
  poupanca: ['lancamentos'], meta: ['lancamentos', 'metas'], positivo: ['lancamentos'] };

// Converte os alertas do motor + sinais de atividade em sinais do Radar
function sinaisDoCliente(c, p, agora) {
  const s = [];
  const temArea = a => (c.areas || []).includes(a);
  // Reserva só faz sentido se o cliente cadastrou alguma conta bancária ou patrimônio
  const temBaseReserva = ((c.dados && c.dados.contas) || []).length > 0 || ((c.dados && c.dados.patrimonio) || []).length > 0;
  const podeUsar = al => (AREA_ALERTA[al.tipo] || ['lancamentos']).every(temArea) && (al.tipo !== 'reserva' || temBaseReserva);
  const alertas = (p ? p.alertas : []).filter(podeUsar);

  // Contas atrasadas: o motor só gera alertas quando há lançamentos; quem
  // compartilhou só Contas a pagar também precisa aparecer.
  if (p && temArea('contas_pagar') && p.contas_pagar.atrasadas.length && !alertas.some(a => a.tipo === 'contas_atrasadas')) {
    const tot = p.contas_pagar.atrasadas.reduce((x, y) => x + y.valor, 0);
    alertas.unshift({ tipo: 'contas_atrasadas', severidade: 'alta',
      titulo: p.contas_pagar.atrasadas.length === 1 ? '1 conta atrasada' : `${p.contas_pagar.atrasadas.length} contas atrasadas`,
      texto: `${p.contas_pagar.atrasadas.map(x => x.descricao).join(', ')} — ${motor.reais(tot)} em atraso.`,
      acoes: ['Combinar com o cliente o pagamento das contas atrasadas antes de outros gastos.'] });
  }

  for (const a of alertas) {
    if (a.tipo === 'positivo') continue;
    const cor = a.severidade === 'alta' ? 'vermelho' : 'amarelo';
    let risco = 0;
    if (a.tipo === 'contas_atrasadas') risco = p.contas_pagar.atrasadas.reduce((x, y) => x + y.valor, 0);
    if (a.tipo === 'projecao') risco = Math.abs(Math.min(p.mes_atual.saldo_projetado, 0));
    s.push({ tipo: a.tipo, cor, titulo: a.titulo, texto: a.texto, acao: (a.acoes || [])[0] || null, risco });
  }

  // Dias sem lançar
  if (temArea('lancamentos') && c.tem_lancamentos) {
    const d = diasDesde(c.ultimo_lancamento_em, agora);
    if (d !== null && d >= DIAS_VERMELHO) s.push({ tipo: 'sumiu', cor: 'vermelho', titulo: `Sem lançar há ${d} dias`,
      texto: 'Sinal de que se afastou do método.', acao: 'Retomar o contato e ajudar a colocar os lançamentos em dia.', risco: 0 });
    else if (d !== null && d >= DIAS_AMARELO) s.push({ tipo: 'pouco_movimento', cor: 'amarelo', titulo: `Sem lançar há ${d} dias`,
      texto: 'O registro está ficando para trás.', acao: 'Mandar um lembrete leve para lançar os gastos da semana.', risco: 0 });
  }

  // Check-in difícil (só os que o cliente marcou para compartilhar)
  if (c.checkin && Number(c.checkin.humor) > 0 && Number(c.checkin.humor) <= 2) {
    s.push({ tipo: 'checkin', cor: 'amarelo', titulo: `Último check-in: semana difícil (humor ${c.checkin.humor} de 5)`,
      texto: c.checkin.incomodou ? `"${String(c.checkin.incomodou).slice(0, 140)}"` : '', acao: 'Perguntar como está e oferecer uma conversa rápida.', risco: 0 });
  }
  return { sinais: s, positivo: alertas.find(a => a.tipo === 'positivo') || null };
}

// Mensagem pronta para o WhatsApp, a partir do sinal mais importante
function mensagem(c, sinal, positivo, consultor, temAcesso) {
  const n = primeiroNome(c.nome) || 'tudo bem';
  const ass = `\n\n${primeiroNome(consultor) || 'Seu consultor'}, ANT Capital`;
  if (!temAcesso) return `Oi, ${n}! Tudo bem? Para eu acompanhar seu planejamento de perto ao longo do mês, você pode liberar o acesso no app em Cadastros → Meu consultor? Leva um minuto, e assim consigo te avisar antes que algo aperte.${ass}`;
  if (!sinal) {
    if (c.tem_lancamentos === false) return `Oi, ${n}! Tudo bem? Vi que você ainda não começou os lançamentos no app. Quer que eu te ajude a dar o primeiro passo? Em 15 minutos deixamos tudo pronto para você acompanhar o mês com tranquilidade.${ass}`;
    if (positivo) return `Oi, ${n}! Passando para dar os parabéns: ${positivo.texto.charAt(0).toLowerCase() + positivo.texto.slice(1).replace(/\.$/, '')}. Esse é o resultado da sua disciplina. Que tal conversarmos sobre o próximo passo, como reforçar a reserva ou acelerar uma meta?${ass}`;
    return `Oi, ${n}! Tudo bem? Dei uma olhada no seu planejamento e está tudo em ordem por aqui. Se quiser revisar alguma meta ou tirar uma dúvida, é só me chamar.${ass}`;
  }
  const t = {
    contas_atrasadas: `vi que há conta em atraso (${sinal.texto.split(' — ')[0]}). Que tal resolvermos isso primeiro, para evitar multa e juros?`,
    projecao: `vi que ${sinal.titulo.replace('No ritmo atual, ', 'no ritmo atual, ')}. Dá para ajustar com pequenas mudanças.`,
    orcamento: `vi que ${sinal.titulo.charAt(0).toLowerCase() + sinal.titulo.slice(1)}. Vamos combinar um teto até o fim do mês?`,
    tendencia: `vi que ${sinal.titulo.charAt(0).toLowerCase() + sinal.titulo.slice(1)} neste mês. Vale ficarmos de olho juntos.`,
    dividas: `vi que as parcelas das dívidas estão pesando no orçamento (${sinal.titulo.replace('Dívidas comprometem ', '')}). Tenho algumas ideias para aliviar isso.`,
    reserva: `quero te ajudar a fortalecer a sua reserva de emergência, que hoje está curta.`,
    poupanca: `vi que está sobrando pouco no fim do mês. Tenho uma sugestão simples para começar a guardar.`,
    meta: `vi que a ${sinal.titulo.replace(' fora do ritmo', '').toLowerCase()} está fora do ritmo. Podemos ajustar o plano para você chegar lá.`,
    sumiu: `faz alguns dias que não vejo lançamentos novos no app. Está tudo bem? Se a rotina apertou, te ajudo a colocar em dia.`,
    pouco_movimento: `notei que os lançamentos ficaram um pouco para trás nesta semana. Que tal tirarmos 10 minutos para atualizar?`,
    checkin: `vi no seu check-in que a semana foi difícil. Quer conversar um pouco sobre isso?`,
  }[sinal.tipo] || `vi um ponto do seu planejamento que vale conversarmos.`;
  if (sinal.tipo === 'checkin') return `Oi, ${n}! Tudo bem? Vi no seu check-in que a semana foi difícil. Estou por aqui: quer conversar 15 minutos esta semana para vermos isso juntos?${ass}`;
  return `Oi, ${n}! Tudo bem? Dei uma olhada no seu planejamento e ${t} Tem 15 minutos esta semana para conversarmos?${ass}`;
}

export function montarRadar(bruto, agora = Date.now(), hoje = motor.hojeBrasil()) {
  const consultor = bruto?.consultor || '';
  const ORDEM = { vermelho: 0, amarelo: 1, verde: 2, sem_dados: 3 };
  const lista = (bruto?.clientes || []).map(c => {
    const temAcesso = (c.areas || []).length > 0;
    let p = null;
    if (temAcesso && c.dados) { try { p = motor.calcularPainel(c.dados, hoje); } catch (e) { console.error('[radar] motor', c.id, e.message); } }
    const { sinais, positivo } = temAcesso ? sinaisDoCliente(c, p, agora) : { sinais: [], positivo: null };
    const temDados = temAcesso && (c.tem_lancamentos || (p && p.contas_pagar.atrasadas.length) || sinais.length);
    const vermelhos = sinais.filter(s => s.cor === 'vermelho');
    const cor = !temDados ? 'sem_dados' : vermelhos.length ? 'vermelho' : sinais.length ? 'amarelo' : 'verde';
    const principal = vermelhos[0] || sinais[0] || null;
    const risco = Math.round(sinais.reduce((x, s) => x + (s.risco || 0), 0) * 100) / 100;
    return {
      id: c.id, nome: c.nome, areas: c.areas || [], whatsapp: c.whatsapp || null,
      ultimo_contato_em: c.ultimo_contato_em || null,
      dias_sem_contato: diasDesde(c.ultimo_contato_em, agora),
      dias_sem_lancar: c.tem_lancamentos ? diasDesde(c.ultimo_lancamento_em, agora) : null,
      cor, motivo_sem_dados: !temAcesso ? 'nao_compartilha' : (!temDados ? 'sem_lancamentos' : null),
      sinais: sinais.sort((a, b) => ORDEM[a.cor] - ORDEM[b.cor]),
      positivo: positivo ? { titulo: positivo.titulo, texto: positivo.texto } : null,
      acao_sugerida: principal ? principal.acao : (positivo ? 'Elogiar o resultado e propor o próximo passo.' : (temDados ? 'Manter o acompanhamento normal.' : (temAcesso ? 'Ajudar o cliente a começar os lançamentos.' : 'Pedir que libere o acesso em Meu consultor.'))),
      valor_em_risco: risco,
      mensagem: mensagem(c, principal, positivo, consultor, temAcesso),
    };
  });
  // Ordem: cor → mais sinais vermelhos → mais sinais → maior valor em risco → mais tempo sem contato
  lista.sort((a, b) => ORDEM[a.cor] - ORDEM[b.cor]
    || b.sinais.filter(s => s.cor === 'vermelho').length - a.sinais.filter(s => s.cor === 'vermelho').length
    || b.sinais.length - a.sinais.length
    || b.valor_em_risco - a.valor_em_risco
    || (b.dias_sem_contato ?? 9999) - (a.dias_sem_contato ?? 9999)
    || String(a.nome).localeCompare(String(b.nome), 'pt-BR'));
  const resumo = { vermelho: 0, amarelo: 0, verde: 0, sem_dados: 0 };
  lista.forEach(c => { resumo[c.cor]++; });
  return { gerado_em: new Date(agora).toISOString(), consultor, resumo, clientes: lista };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ erro: 'Método não permitido' });
  try {
    const user = await usuarioDoToken(req);
    if (!user?.id) return res.status(401).json({ erro: 'Usuário não autenticado' });
    if (!(await ehConsultor(user.id))) return res.status(403).json({ erro: 'Área exclusiva do consultor' });
    return res.status(200).json(montarRadar(await radarDados(user.id)));
  } catch (err) {
    console.error('[radar] Erro:', err);
    return res.status(500).json({ erro: 'Erro interno' });
  }
}
