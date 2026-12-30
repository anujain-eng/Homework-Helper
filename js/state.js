// ==========================================================================
// EmeraldQuest — State Management + GitHub Sync + localStorage Cache
// ==========================================================================

// Global state object — holds ALL player data
let AppState = {
  currentPlayer: null,
  players: {}
};

// Default data for a brand new player
function createDefaultPlayerData(name, avatar, question, answer) {
  return {
    name: name,
    avatar: avatar,
    secretQuestion: question,
    secretAnswer: answer.toLowerCase().trim(),
    emeralds: 0,
    character: null,
    characterUnlocked: false,
    equippedItems: { clothes: null, hair: null, ears: null, accessory: null },
    ownedItems: [],
    pets: [{ id: 'dog', name: 'Buddy', emoji: '🐶', rarity: 'common', happiness: 100 }],
    homes: [],
    petsInHomes: {},
    defeatedDemons: [],
    activeDemon: null,
    activeDemonHP: null,
    questMode: 'hunt',
    streak: 0,
    questionsCompleted: 0,
    lastLogin: new Date().toISOString().split('T')[0],
    birthdayBonusClaimed: '',
    chatHistory: [],
    chatStats: []
  };
}

// ── localStorage helpers ─────────────────────────────────────────────
function saveToLocal() {
  try {
    localStorage.setItem('eq_state', JSON.stringify(AppState));
  } catch (e) {
    console.warn('Failed to save to localStorage:', e);
  }
}

function loadFromLocal() {
  try {
    const data = localStorage.getItem('eq_state');
    if (data) {
      AppState = JSON.parse(data);
      // Ensure Amyra has at least 90 emeralds for testing
      if (AppState.players && AppState.players['Amyra'] && AppState.players['Amyra'].emeralds < 90) {
        AppState.players['Amyra'].emeralds = 90;
        AppState.players['Amyra'].characterUnlocked = true;
      }
      return true;
    }
  } catch (e) {
    console.warn('Failed to load from localStorage:', e);
  }
  return false;
}

function getApiKey() {
  return localStorage.getItem('eq_api_key') || '';
}

function setApiKey(key) {
  localStorage.setItem('eq_api_key', key);
}

function getGitHubToken() {
  return localStorage.getItem('eq_github_token') || '';
}

function setGitHubToken(token) {
  localStorage.setItem('eq_github_token', token);
}

function getGitHubRepo() {
  return localStorage.getItem('eq_github_repo') || CONFIG.GITHUB_REPO;
}

function setGitHubRepo(repo) {
  // A different repo is a different cloud save, so forget what was synced
  if (repo !== getGitHubRepo()) localStorage.removeItem('eq_synced_players');
  localStorage.setItem('eq_github_repo', repo);
}

// ── Current player shortcut ──────────────────────────────────────────
function getCurrentPlayer() {
  if (!AppState.currentPlayer || !AppState.players[AppState.currentPlayer]) return null;
  return AppState.players[AppState.currentPlayer];
}

// ── Save state (local + debounced GitHub) ────────────────────────────
let _saveTimeout = null;
function saveState() {
  const player = getCurrentPlayer();
  if (player) player.updatedAt = Date.now();
  saveToLocal();
  // Debounce GitHub saves
  clearTimeout(_saveTimeout);
  _saveTimeout = setTimeout(autoSaveToGitHub, CONFIG.SAVE_DEBOUNCE_MS);
}

// ── Text <-> base64 (UTF-8 safe, so emoji survive) ───────────────────
// Plain btoa() throws on emoji, and plain atob() scrambles them.
function encodeSaveText(text) {
  let binary = '';
  new TextEncoder().encode(text).forEach(b => { binary += String.fromCharCode(b); });
  return btoa(binary);
}

function decodeSaveText(base64) {
  const binary = atob(base64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
}

// ── Sync bookkeeping ─────────────────────────────────────────────────
// Remembers which players this device has already synced.
function getSyncedPlayers() {
  try {
    return JSON.parse(localStorage.getItem('eq_synced_players')) || {};
  } catch (e) {
    return {};
  }
}

function markPlayersSynced(names) {
  const synced = {};
  names.forEach(name => { synced[name] = true; });
  localStorage.setItem('eq_synced_players', JSON.stringify(synced));
}

// ── GitHub API helpers ───────────────────────────────────────────────
function syncError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function describeGitHubError(status) {
  if (status === 401) return 'GitHub token is wrong or expired';
  if (status === 403) return 'GitHub token is not allowed to save here';
  if (status === 404) return 'GitHub repo not found, or the token cannot open it';
  if (status === 409 || status === 422) return 'Another device was saving. Try again';
  return `GitHub error ${status}`;
}

// The save branch only exists in the game's own repo. Any other repo uses its default branch.
function getSaveBranch() {
  return getGitHubRepo().toLowerCase() === CONFIG.GITHUB_REPO.toLowerCase() ? CONFIG.GITHUB_BRANCH : '';
}

function gitHubHeaders() {
  return {
    'Authorization': `Bearer ${getGitHubToken()}`,
    'Accept': 'application/vnd.github.v3+json'
  };
}

function gitHubFileUrl() {
  return `${CONFIG.GITHUB_API}/repos/${getGitHubRepo()}/contents/${CONFIG.GITHUB_SAVE_FILE}`;
}

// Returns { sha, players }, or null if there is no save file yet. Throws on any other problem.
async function fetchCloudSave() {
  const branch = getSaveBranch();
  const url = gitHubFileUrl() + (branch ? `?ref=${encodeURIComponent(branch)}` : '');
  const response = await fetch(url, { headers: gitHubHeaders(), cache: 'no-store' });
  if (response.status === 404) return null;
  if (!response.ok) throw syncError(describeGitHubError(response.status), response.status);

  const data = await response.json();
  try {
    return { sha: data.sha, players: JSON.parse(decodeSaveText(data.content)).players || {} };
  } catch (e) {
    // Stop here rather than overwrite a save we cannot read
    throw syncError('The cloud save file could not be read');
  }
}

// ── Merge cloud players into this device ─────────────────────────────
function cloudHasMoreProgress(cloud, local) {
  const cloudDone = cloud.questionsCompleted || 0;
  const localDone = local.questionsCompleted || 0;
  if (cloudDone !== localDone) return cloudDone > localDone;
  return (cloud.emeralds || 0) > (local.emeralds || 0);
}

function mergeCloudPlayers(cloudPlayers) {
  const synced = getSyncedPlayers();
  for (const [name, cloud] of Object.entries(cloudPlayers)) {
    const local = AppState.players[name];
    if (!local) {
      // Synced before but gone now = deleted on this device, so don't bring it back
      if (!synced[name]) AppState.players[name] = cloud;
      continue;
    }

    // Already synced: the latest change wins (emerald counts can't decide it, since kids spend them).
    // First sync on this device: the most progress wins, so a brand new device can't wipe the cloud.
    const useCloud = synced[name]
      ? (cloud.updatedAt || 0) > (local.updatedAt || 0)
      : cloudHasMoreProgress(cloud, local);

    if (useCloud) {
      const history = cloud.chatHistory && cloud.chatHistory.length ? cloud.chatHistory : (local.chatHistory || []);
      AppState.players[name] = { ...cloud, chatHistory: history };
    } else if (!synced[name]) {
      local.updatedAt = Date.now();
    }
  }
}

// ── GitHub API: Load ─────────────────────────────────────────────────
async function loadFromGitHub() {
  if (!getGitHubToken() || !getGitHubRepo()) return false;
  try {
    const cloud = await fetchCloudSave();
    if (!cloud) return false;
    mergeCloudPlayers(cloud.players);
    markPlayersSynced(Object.keys(cloud.players));
    saveToLocal();
    return true;
  } catch (e) {
    console.warn('Failed to load from GitHub:', e);
    return false;
  }
}

// ── GitHub API: Save ─────────────────────────────────────────────────
async function pushToGitHub() {
  // Always start from the latest cloud copy so other devices' progress is kept
  const cloud = await fetchCloudSave();
  if (cloud) {
    mergeCloudPlayers(cloud.players);
    saveToLocal();
  }

  // Exclude chat history to keep file small
  const saveData = { players: {} };
  for (const [name, player] of Object.entries(AppState.players)) {
    saveData.players[name] = { ...player, chatHistory: [] };
  }

  const body = {
    message: `EmeraldQuest auto-save ${new Date().toISOString()}`,
    content: encodeSaveText(JSON.stringify(saveData, null, 2))
  };
  const branch = getSaveBranch();
  if (branch) body.branch = branch;
  if (cloud) body.sha = cloud.sha;

  const response = await fetch(gitHubFileUrl(), {
    method: 'PUT',
    headers: { ...gitHubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw syncError(describeGitHubError(response.status), response.status);
  markPlayersSynced(Object.keys(saveData.players));
}

// Resolves to { ok: true } or { ok: false, error }. Never throws.
let _saveQueue = Promise.resolve();
function saveToGitHub() {
  _saveQueue = _saveQueue.then(async () => {
    if (!getGitHubToken() || !getGitHubRepo()) {
      return { ok: false, notSetUp: true, error: 'Add a GitHub token in Settings first' };
    }
    try {
      try {
        await pushToGitHub();
      } catch (e) {
        // Another device saved in between: merge its copy and try once more
        if (e.status !== 409 && e.status !== 422) throw e;
        await pushToGitHub();
      }
      return { ok: true };
    } catch (e) {
      console.warn('Failed to save to GitHub:', e);
      return { ok: false, error: e.status || !(e instanceof TypeError) ? e.message : 'No internet connection' };
    }
  });
  return _saveQueue;
}

// Background save: warn once per problem instead of failing silently
let _lastSaveError = null;
async function autoSaveToGitHub() {
  const result = await saveToGitHub();
  if (result.ok || result.notSetUp) {
    _lastSaveError = null;
  } else if (result.error !== _lastSaveError) {
    _lastSaveError = result.error;
    showToast(`Cloud save didn't work: ${result.error} ⚠️`, 5000);
  }
}

// ── Daily login bonus check ──────────────────────────────────────────
function checkDailyBonus(player) {
  const today = new Date().toISOString().split('T')[0];
  if (player.lastLogin !== today) {
    player.lastLogin = today;
    return true; // Bonus available
  }
  return false;
}

// ── Birthday check ───────────────────────────────────────────────────
function isBirthday() {
  const now = new Date();
  return now.getMonth() + 1 === CONFIG.BIRTHDAY_MONTH && now.getDate() === CONFIG.BIRTHDAY_DAY;
}

function getBirthdayCountdown() {
  const now = new Date();
  let bday = new Date(now.getFullYear(), CONFIG.BIRTHDAY_MONTH - 1, CONFIG.BIRTHDAY_DAY);
  if (bday < now) bday.setFullYear(bday.getFullYear() + 1);
  const diff = Math.ceil((bday - now) / (1000 * 60 * 60 * 24));
  return diff;
}
