let scanTimer = null;
let scanning = false;

function installStyles() {
  if (document.querySelector('#mh-communications-open-client-styles')) return;
  const style = document.createElement('style');
  style.id = 'mh-communications-open-client-styles';
  style.textContent = `
    .mh-open-client{border:1px solid #b8cad6;background:#f5f9fb;color:#28495e;border-radius:10px;padding:7px 10px;font:inherit;font-size:.72rem;font-weight:850;cursor:pointer;white-space:nowrap}
    .mh-open-client:hover{background:#eaf2f6;border-color:#91acbd}.mh-open-client:disabled{opacity:.55;cursor:wait}
    .sms-conversation-manage{grid-template-columns:minmax(0,1fr) auto auto!important}
    .sms-conversation-manage>.mh-open-client{height:100%;min-width:96px;border-radius:13px}
    .mh-message-delete-row,.mh-call-delete-row{gap:6px;flex-wrap:wrap}
    .sms-bubble .mh-open-client{padding:3px 7px;font-size:.62rem;border-radius:7px;background:transparent}
    .mh-call-delete-row .mh-open-client{padding:4px 8px;font-size:.65rem}
    .sms-head-actions .mh-open-client{padding:8px 10px}
    @media(max-width:620px){
      .sms-conversation-manage{grid-template-columns:1fr 1fr!important}
      .sms-conversation-manage>.sms-conversation-card{grid-column:1/-1}
      .sms-conversation-manage>.mh-open-client,.sms-conversation-manage>.mh-comm-delete{width:100%;height:auto}
    }
  `;
  document.head.append(style);
}

function openClientRecord(clientId) {
  if (clientId) window.dispatchEvent(new CustomEvent('mig:open-communications-client', {detail: {clientId}}));
}

function makeOpenButton(clientId, label = 'Open Client') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mh-open-client';
  button.dataset.openClient = clientId;
  button.dataset.clientId = clientId;
  button.textContent = label;
  button.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    openClientRecord(clientId);
  };
  return button;
}

function decorateConversationCards() {
  document.querySelectorAll('.sms-conversation-manage').forEach(wrap => {
    if (wrap.querySelector(':scope > .mh-open-client')) return;
    const card = wrap.querySelector('.sms-conversation-card[data-sms-conversation]');
    const clientId = card?.dataset.smsConversation || '';
    if (!clientId) return;
    const button = makeOpenButton(clientId);
    const deleteButton = wrap.querySelector(':scope > .mh-comm-delete');
    if (deleteButton) wrap.insertBefore(button, deleteButton);
    else wrap.append(button);
  });
}

function decorateTextDialogs() {
  document.querySelectorAll('dialog.sms-thread-dialog[data-client-id]').forEach(dialog => {
    const clientId = dialog.dataset.clientId || '';
    if (!clientId) return;

    const head = dialog.querySelector('.sms-head-actions');
    if (head && !head.querySelector('[data-open-client]')) head.prepend(makeOpenButton(clientId));

    dialog.querySelectorAll('[data-sms-thread] > .sms-bubble').forEach(bubble => {
      let actions = bubble.querySelector('.mh-message-delete-row');
      if (!actions) {
        actions = document.createElement('div');
        actions.className = 'mh-message-delete-row';
        bubble.append(actions);
      }
      if (!actions.querySelector('[data-open-client]')) actions.prepend(makeOpenButton(clientId));
    });
  });
}

function putOpenOnCallRow(rowNode, clientId) {
  if (!rowNode || !clientId) return;
  let actions = rowNode.querySelector('.mh-call-delete-row');
  if (!actions) {
    actions = document.createElement('div');
    actions.className = 'mh-call-delete-row';
    rowNode.append(actions);
  }
  if (!actions.querySelector('[data-open-client]')) actions.prepend(makeOpenButton(clientId));
}

function decorateGlobalCalls() {
  document.querySelectorAll('[data-call-list] > .mh-call-row[data-call-id][data-client-id]')
    .forEach(row => putOpenOnCallRow(row, row.dataset.clientId));
}

async function decorateClientCallDialogs() {
  for (const dialog of Array.from(document.querySelectorAll('dialog.mh-call-data-dialog[data-client-id]'))) {
    const clientId = dialog.dataset.clientId || '';
    if (!clientId) continue;
    const head = dialog.querySelector('.mh-call-data-actions');
    if (head && !head.querySelector('[data-open-client]')) head.prepend(makeOpenButton(clientId));
    dialog.querySelectorAll('[data-client-call-dialog-list] > .mh-call-row').forEach(row => putOpenOnCallRow(row, row.dataset.clientId));
  }
}

async function scan() {
  if (scanning) return;
  scanning = true;
  try {
    decorateConversationCards();
    decorateTextDialogs();
    await decorateGlobalCalls();
    await decorateClientCallDialogs();
  } finally {
    scanning = false;
  }
}

function scheduleScan() {
  window.clearTimeout(scanTimer);
  scanTimer = window.setTimeout(() => void scan(), 75);
}

installStyles();
window.addEventListener('mig:communications-rendered', scheduleScan);
window.addEventListener('hashchange', scheduleScan);
window.addEventListener('focus', scheduleScan);
window.setTimeout(() => void scan(), 0);

window.MHOpenClientFromCommunications = openClientRecord;
