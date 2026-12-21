import { normalizeCallPhone } from './client-call-launcher.js';

// Bind the rendered cards to the corresponding saved records before the
// layout extension groups them by outcome. Display text is never dialed.
export function bindCampaignCalls(host, state, openClientCall) {
  const campaign = state.campaign;
  if (!campaign || campaign.status !== 'active') return;
  const rows = new Map(state.members.map(row => [row.id, row]));
  for (const card of host.querySelectorAll('.cmp-member')) {
    const row = rows.get(card.dataset.cmpMember);
    const name = card.querySelector('.cmp-person strong');
    const phone = normalizeCallPhone(row?.phone);
    if (!name || !phone || !row.client_id || !row.contact_status || row.contact_status === 'do_not_call' ||
        !['active','inactive','prospect'].includes(row.client_status)) continue;
    const { id, assigned_agent_id: agentId } = campaign;
    const { id: memberId, client_id: clientId } = row;
    const call = host.ownerDocument.createElement('button');
    call.type = 'button';
    call.className = 'cmp-call-placeholder';
    call.setAttribute('aria-label', 'Call ' + (name.textContent.trim() || 'client'));
    call.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h4l2 5-3 2a14 14 0 0 0 3 3l2-3 5 2v4c0 2-2 3-4 3C9 20 4 15 4 8c0-2 1-4 3-4Z"/></svg><span>Call</span>';
    const line = host.ownerDocument.createElement('div');
    line.className = 'cmp-name-call-line';
    name.before(line); line.append(name, call);
    const isCurrent = () => call.isConnected && host.contains(card) && card.dataset.cmpMember === memberId &&
      state.campaignId === id && state.campaign?.status === 'active' && state.campaign.assigned_agent_id === agentId &&
      state.members.includes(row) && row.client_id === clientId && row.contact_status !== 'do_not_call' &&
      ['active','inactive','prospect'].includes(row.client_status) && normalizeCallPhone(row.phone) === phone;
    call.onclick = event => {
      event.preventDefault(); event.stopPropagation();
      if (isCurrent()) openClientCall(clientId, null, { id, agentId, memberId, phone, isCurrent });
    };
  }
}
