import { makeClientSearch } from './client-age-search.js?v=deceased-archive-1';
import { createCampaignRepository } from './campaigns-repository.js?v=campaign-completion-notes-1';
import { createWorkspace } from './workspace.js?v=birthday-bulk-text-1';
import { mhRepository, supabase } from './supabase-repository.js';
import './username-user-access.js?v=1';
import { installAdminUsers } from './admin-users.js?v=optimization-2';
import { installPullToRefresh } from './pull-to-refresh.js';
import { installAppointmentSingleAgent } from './appointment-ui.js?v=optimization-2';
import { installCarrierVault } from './carriers-ui.js';
import { installPersonalAccountLogins } from './personal-account-logins-ui.js';
import { installMayerJustinCalendar } from './calendar-sync.js?v=appointment-actions-1';
import { installClientAgeFilter } from './client-age-filter.js';
import { installClientDelete } from './client-delete.js';
import { installSimpleDashboardNote } from './dashboard-note-simple.js?v=shared-notes-search-1';
import { installDashboardTodo } from './dashboard-todo.js?v=1';
import { installDashboardCollapse } from './dashboard-collapse.js?v=2';
import { installClientDateAndDragDrop } from './client-date-dragdrop.js';
import { installClientDuplicateCheck } from './client-duplicate-check.js?v=duplicate-override-1';
import { installFastNavigation } from './navigation-speed.js?v=arctos-nav-1';
import { createFeatureLoader } from './feature-loader.js';
// Client footer actions must initialize on EVERY CRM login, not only after
// visiting Messages. This module also initializes the Text Client button.
import './ringcentral-ui-adjustments.js?v=client-footer-always-1';

const root = document.querySelector('#app');
installPullToRefresh();

mhRepository.searchClients = makeClientSearch(supabase);
mhRepository.campaigns = createCampaignRepository(supabase);

function applyCurrentUserToClientSearch(form = root.querySelector('#client-search')) {
  if (!form || !mhRepository.user?.id) return;
  if (['owner','admin'].includes(mhRepository.profile?.role) && mhRepository.agents.length > 1) return;
  const agent = form.elements.namedItem('agent');
  if (!agent || agent.value === mhRepository.user.id) return;
  agent.value = mhRepository.user.id;
  agent.dispatchEvent(new Event('input', { bubbles: true }));
  agent.dispatchEvent(new Event('change', { bubbles: true }));
}

root.addEventListener('submit', event => {
  if (event.target?.id === 'client-search') applyCurrentUserToClientSearch(event.target);
}, true);
root.addEventListener('click', event => {
  if (event.target?.closest?.('[data-reset-search]')) setTimeout(() => applyCurrentUserToClientSearch(), 0);
}, true);

export async function startWorkspace() {
  const signedIn = await mhRepository.initialize();
  if (!signedIn) throw new Error('Your session expired. Please sign in again.');
  document.body.dataset.crmRole = mhRepository.profile.role;
  document.body.dataset.singleAgent = String(mhRepository.agents.length <= 1);
  if (!location.hash || location.hash === '#/' || location.hash === '#') history.replaceState(null, '', '#/dashboard');
  if (['owner','admin'].includes(mhRepository.profile?.role)) installMayerJustinCalendar();
  installClientDuplicateCheck();
  installFastNavigation(root);
  // Put the authenticated shell and calendar on screen before loading the
  // large optional client/campaign enhancement chunk. Previously these imports
  // were awaited, delaying EVERY login and dashboard opening.
  const ensureFeature = createFeatureLoader({
    client: () => import('./workspace-extensions.js?v=birthday-bulk-text-1'),
    campaign: () => import('./workspace-campaign-extensions.js?v=campaign-completion-notes-1'),
    lead: () => import('./workspace-lead-extensions.js?v=arctos-perf-1'),
    quick: () => import('./workspace-quick-extensions.js?v=arctos-perf-1')
  });
  const features = {
    ensureClientFeatures: () => ensureFeature('client'),
    ensureCampaignFeatures: () => ensureFeature('campaign'),
    ensureLeadFeatures: () => ensureFeature('lead'),
    ensureQuickFeatures: () => ensureFeature('quick')
  };
  createWorkspace(root, mhRepository, features);
  // Only the small toolbar/formatting helpers start after first paint.
  // Client, lead, and campaign observers load on first use and are cached.
  const loadEnhancements = () => {
    void Promise.allSettled([
      import('./input-formatting.js?v=optimization-2')
    ]).then(results => results.forEach((result, index) => {
      if (result.status === 'rejected')
        console.error('CRM enhancement failed to load (' + index + '):', result.reason);
    }));
  };
  requestAnimationFrame(() => setTimeout(loadEnhancements, 0));
  installClientAgeFilter(root);
  installClientDelete(root, mhRepository);
  installSimpleDashboardNote(root);
  installDashboardTodo(root);
  installDashboardCollapse(root);
  installClientDateAndDragDrop(root);
  installAppointmentSingleAgent(root, mhRepository);
  installAdminUsers(root, mhRepository);
  installCarrierVault(root);
  installPersonalAccountLogins(root, { userId: mhRepository.user.id });
  applyCurrentUserToClientSearch();

  let communicationsPromise = null;
  const loadCommunicationsFeatures = () => {
    if (communicationsPromise) return communicationsPromise;
    communicationsPromise = import('./communications-ui.js?v=communications-perf-3')
      .then(() => import('./ringcentral-readonly.js?v=ringcentral-review-1'))
      .then(() => import('./communications-layout-fix.js?v=communications-layout-2'))
      .then(() => import('./communications-delete.js?v=communications-delete-2'))
      .then(() => import('./communications-open-client.js?v=communications-open-client-2'))
      .then(() => import('./ringcentral-call-review.js?v=call-days-collapsed-1'))
      .catch(error => {
        communicationsPromise = null;
        console.error('Communications UI failed to load.', error);
      });
    return communicationsPromise;
  };
  const maybeLoadCommunications = () => {
    if (location.hash.startsWith('#/communications')) void loadCommunicationsFeatures();
  };
  window.addEventListener('hashchange', maybeLoadCommunications);
  maybeLoadCommunications();
}
