import { SUPABASE_URL, SUPABASE_ANON_KEY, WORKER_URL, R2_PUBLIC_URL } from './config.js';
import {
  TAXONOMY_CACHE_KEY,
  buildTopicCacheKey,
  loadCache,
  saveCache,
  removeCache,
  clearTopicFileCaches,
} from './archiveCache.js';

// Validate and log Supabase configuration status (masking key to first 15 chars)
const cleanSupabaseUrl = typeof SUPABASE_URL === 'string' ? SUPABASE_URL.trim().replace(/\/+$/, '') : '';
const cleanSupabaseKey = typeof SUPABASE_ANON_KEY === 'string' ? SUPABASE_ANON_KEY.trim() : '';
const keyPrefix = cleanSupabaseKey ? `${cleanSupabaseKey.slice(0, 15)}...` : '(missing)';
const isClientKeyFormat = cleanSupabaseKey.startsWith('sb_publishable_') || cleanSupabaseKey.startsWith('eyJ');
const isSecretKey = cleanSupabaseKey.startsWith('sb_secret_');
const hasSupabaseCdn = Boolean(window.supabase && typeof window.supabase.createClient === 'function');

console.info('[DIU Notes] Supabase config check:', {
  urlLoaded: Boolean(cleanSupabaseUrl),
  url: cleanSupabaseUrl || '(missing)',
  keyLoaded: Boolean(cleanSupabaseKey),
  keyPreview: keyPrefix,
  keyLength: cleanSupabaseKey.length,
  validClientKeyFormat: isClientKeyFormat && !isSecretKey,
  cdnLoaded: hasSupabaseCdn,
});

if (!cleanSupabaseUrl || !cleanSupabaseKey) {
  console.error('[DIU Notes] Missing SUPABASE_URL or SUPABASE_ANON_KEY in config.js');
} else if (isSecretKey) {
  console.error('[DIU Notes] Security error: sb_secret_ keys must never be used in frontend config.js');
} else if (!isClientKeyFormat) {
  console.warn('[DIU Notes] Unexpected SUPABASE_ANON_KEY format; expected sb_publishable_... or eyJ...');
}

if (!hasSupabaseCdn) {
  console.error('[DIU Notes] Supabase JS v2 CDN failed to load before app.js');
}

// Initialize Supabase JS v2 client from CDN global (URL first, anon/publishable key second)
const supabase = window.supabase.createClient(cleanSupabaseUrl, cleanSupabaseKey);

// Configure pdf.js worker source
if (window.pdfjsLib) {
  window.pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

// ==================== CONSTANTS ====================
const ALLOWED_EXTENSIONS = ['pdf', 'c', 'cpp', 'py', 'sql'];
const CODE_EXTENSIONS = ['c', 'cpp', 'py', 'sql'];
const MAX_CODE_BYTES = 200 * 1024; // 200 KB
const MAX_PDF_BYTES = 15 * 1024 * 1024; // 15 MB
const DAILY_UPLOAD_LIMIT = 5;
const TOTAL_UPLOAD_LIMIT = 50;
const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.oceanmallik.diunote';

const YEAR_ORDER = ['1st Year', '2nd Year', '3rd Year', '4th Year'];
const SEMESTER_ORDER = ['1st Semester', '2nd Semester', '3rd Semester'];
const EXAM_ORDER = ['Midterm', 'Final'];

const SUBMISSION_METADATA_COLUMNS =
  'id, user_id, title, course_code, description, file_type, r2_key, file_size_bytes, is_pinned, upvotes_count, downloads_count, created_at, department, year, semester, subject, exam_type, topic, profiles!submissions_user_id_fkey(full_name, avatar_url)';
const ARCHIVE_PREFETCH_CONCURRENCY = 2;
const ARCHIVE_PREFETCH_MAX_TOPICS = 6;

const HIERARCHY_LEVELS = [
  { key: 'department', label: 'Department', stepLabel: 'Department' },
  { key: 'year', label: 'Year', stepLabel: 'Year' },
  { key: 'semester', label: 'Semester', stepLabel: 'Semester' },
  { key: 'subject', label: 'Subject', stepLabel: 'Subject' },
  { key: 'exam_type', label: 'Exam Type', stepLabel: 'Exam Type' },
  { key: 'topic', label: 'Topic', stepLabel: 'Topic' },
];

// ==================== APPLICATION STATE ====================
const state = {
  session: null,
  user: null,
  profile: null,
  submissions: [],
  pinnedSubmissions: [],
  leaderboardProfiles: [],
  leaderboardMonthly: [],
  leaderboardAllTime: [],
  leaderboardScope: 'monthly',
  leaderboardLoading: false,
  leaderboardLoaded: false,
  subjects: [],
  userUpvotes: new Set(),
  upvotingIds: new Set(),
  userPinnedNotes: new Set(),
  pinningIds: new Set(),
  isLoadingData: true,

  currentView: 'dashboard',
  previousView: 'dashboard',
  dashboardViewMode: 'grid',
  searchQuery: '',
  fileTypeFilter: 'all',

  explorerPath: {
    department: null,
    year: null,
    semester: null,
    subject: null,
    exam_type: null,
    topic: null,
  },
  explorerTypeFilter: 'all',
  archiveTaxonomy: [],
  archiveTaxonomySignature: '',
  archiveTaxonomyLoaded: false,
  archiveTaxonomySyncing: false,
  topicFilesMap: new Map(),
  topicFilesLoading: new Set(),
  lastRevalidatedTopicKey: '',
  prefetchedSubjects: new Set(),
  codeContentCache: new Map(),
  codeFetchToken: 0,

  adminTab: 'uploads',
  batchItems: [],
  batchCounter: 0,
  isBatchUploading: false,
  activeViewerSubmission: null,
  activePdfDoc: null,
  pdfZoom: 2.0,
  pdfRenderToken: 0,
  viewerExpanded: false,
  confirmAction: null,
  bannerDismissed: false,
};

// ==================== DOM HELPERS ====================
const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function makeInitialsAvatar(name) {
  const clean = (name || 'DIU').trim();
  const parts = clean.split(/\s+/);
  const initials = ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || 'D';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="32" fill="#0f766e"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="Inter,sans-serif" font-size="24" font-weight="700">${escapeHtml(initials)}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function getSafeAvatar(url, name) {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    return url;
  }
  return makeInitialsAvatar(name);
}

function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (!num) return '0 B';
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function getFileLabel(fileType) {
  switch (fileType) {
    case 'pdf': return 'PDF';
    case 'c': return 'C';
    case 'cpp': return 'CPP';
    case 'py': return 'PY';
    case 'sql': return 'SQL';
    default: return String(fileType || 'FILE').toUpperCase();
  }
}

function getHljsLanguage(fileType) {
  switch (fileType) {
    case 'c': return 'c';
    case 'cpp': return 'cpp';
    case 'py': return 'python';
    case 'sql': return 'sql';
    default: return 'plaintext';
  }
}

function buildR2Url(r2Key) {
  const base = R2_PUBLIC_URL.replace(/\/+$/, '');
  const key = String(r2Key || '').replace(/^\/+/, '');
  return `${base}/${key}`;
}

function getAuthorName(submission) {
  return submission?.profiles?.full_name || 'DIU Contributor';
}

function isAdmin() {
  return state.profile?.role === 'admin';
}

function isDiuEmail(email) {
  return typeof email === 'string' && email.trim().toLowerCase().endsWith('@diu.edu.bd');
}

function canUpload() {
  if (!state.user) return false;
  return isDiuEmail(state.user.email || state.profile?.email) || isAdmin();
}

function showToast(message, variant = 'info') {
  const container = $('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${variant}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 4200);
}

// ==================== THEME MANAGEMENT ====================
function initTheme() {
  const saved = localStorage.getItem('diu-notes-theme');
  const theme = saved || 'dark';
  applyTheme(theme);
}

function applyTheme(theme) {
  const isDark = theme === 'dark';
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('diu-notes-theme', theme);

  $('hljs-light-theme').disabled = isDark;
  $('hljs-dark-theme').disabled = !isDark;

  $('icon-sun').classList.toggle('hidden', !isDark);
  $('icon-moon').classList.toggle('hidden', isDark);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme');
  applyTheme(current === 'dark' ? 'light' : 'dark');
}

// ==================== MODAL & DRAWER CONTROLS ====================
function openModal(modalId) {
  const modal = $(modalId);
  if (!modal) return;
  modal.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeModal(modalId) {
  if (modalId === 'upload-modal' && state.isBatchUploading) return;
  const modal = $(modalId);
  if (!modal) return;
  modal.classList.add('hidden');
  const anyOpen = document.querySelector('.modal:not(.hidden)');
  if (!anyOpen) {
    document.body.style.overflow = '';
  }
}

function openMobileDrawer() {
  $('drawer-backdrop').classList.remove('hidden');
  $('mobile-drawer').classList.add('open');
  $('mobile-drawer').setAttribute('aria-hidden', 'false');
  $('mobile-menu-btn').setAttribute('aria-expanded', 'true');
}

function closeMobileDrawer() {
  $('drawer-backdrop').classList.add('hidden');
  $('mobile-drawer').classList.remove('open');
  $('mobile-drawer').setAttribute('aria-hidden', 'true');
  $('mobile-menu-btn').setAttribute('aria-expanded', 'false');
}

function openConfirmModal({ title, message, confirmLabel = 'Confirm', onConfirm }) {
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  $('confirm-accept-btn').textContent = confirmLabel;
  state.confirmAction = onConfirm;
  openModal('confirm-modal');
}

// ==================== AUTHENTICATION ====================
async function signInWithGoogle() {
  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: window.location.origin,
    },
  });
  if (error) {
    showToast(`Sign in failed: ${error.message}`, 'error');
  }
}

async function signOut() {
  const { error } = await supabase.auth.signOut();
  if (error) {
    showToast(`Sign out failed: ${error.message}`, 'error');
    return;
  }
  state.session = null;
  state.user = null;
  state.profile = null;
  state.userUpvotes.clear();
  state.userPinnedNotes.clear();
  state.bannerDismissed = false;
  updateAuthUI();
  renderAllViews();
  showToast('Signed out successfully.', 'info');
}

async function fetchUserProfile(user) {
  if (!user) {
    state.profile = null;
    return;
  }

  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', user.id)
    .maybeSingle();

  if (error) {
    console.warn('Error fetching profile:', error.message);
  }

  if (data) {
    state.profile = data;
  } else {
    state.profile = {
      id: user.id,
      email: user.email || '',
      full_name: user.user_metadata?.full_name || user.user_metadata?.name || user.email || 'DIU Student',
      avatar_url: user.user_metadata?.avatar_url || '',
      role: 'user',
      points: 0,
      created_at: user.created_at,
    };
  }
}

async function fetchUserUpvotes(user) {
  state.userUpvotes.clear();
  if (!user) return;

  const { data, error } = await supabase
    .from('upvotes')
    .select('submission_id')
    .eq('user_id', user.id);

  if (error) {
    console.warn('Error fetching upvotes:', error.message);
    return;
  }
  (data || []).forEach((row) => state.userUpvotes.add(row.submission_id));
}

async function fetchUserPinnedNotes(user) {
  state.userPinnedNotes.clear();
  if (!user) return;

  const { data, error } = await supabase
    .from('pinned_notes')
    .select('submission_id')
    .eq('user_id', user.id);

  if (error) {
    console.warn('[DIU Notes] Error fetching pinned_notes:', error.message);
    return;
  }
  (data || []).forEach((row) => state.userPinnedNotes.add(row.submission_id));
}

function updateAuthUI() {
  const loggedIn = Boolean(state.user);
  const uploadAllowed = canUpload();
  const adminUser = isAdmin();

  // Navbar controls
  $('auth-signin-btn').classList.toggle('hidden', loggedIn);
  $('user-menu-wrapper').classList.toggle('hidden', !loggedIn);
  $('open-upload-btn').classList.toggle('hidden', !uploadAllowed);

  // Nav tabs
  $('nav-profile-btn').classList.toggle('hidden', !loggedIn);
  $('nav-admin-btn').classList.toggle('hidden', !adminUser);
  $('dropdown-admin-btn').classList.toggle('hidden', !adminUser);

  // Mobile drawer controls
  $('drawer-signin-btn').classList.toggle('hidden', loggedIn);
  $('drawer-signout-btn').classList.toggle('hidden', !loggedIn);
  $('drawer-upload-btn').classList.toggle('hidden', !uploadAllowed);
  $('drawer-profile-btn').classList.toggle('hidden', !loggedIn);
  $('drawer-admin-btn').classList.toggle('hidden', !adminUser);
  $('profile-upload-btn').classList.toggle('hidden', !uploadAllowed);

  if (loggedIn) {
    const displayName = state.profile?.full_name || state.user.user_metadata?.full_name || state.user.email || 'Account';
    const email = state.profile?.email || state.user.email || '';
    const avatarSrc = getSafeAvatar(state.profile?.avatar_url || state.user.user_metadata?.avatar_url, displayName);

    const navAvatar = $('navbar-avatar');
    navAvatar.src = avatarSrc;
    navAvatar.alt = displayName;
    navAvatar.onerror = () => { navAvatar.src = makeInitialsAvatar(displayName); };

    $('navbar-username').textContent = displayName.split(' ')[0];
    $('dropdown-fullname').textContent = displayName;
    $('dropdown-email').textContent = email;
  }

  // Domain gatekeeping banner for non-DIU Google accounts
  const showNonDiuBanner = loggedIn && !uploadAllowed && !state.bannerDismissed;
  $('domain-banner').classList.toggle('hidden', !showNonDiuBanner);

  // Guard restricted routes
  if (state.currentView === 'profile' && !loggedIn) {
    switchView('dashboard');
  } else if (state.currentView === 'admin' && !adminUser) {
    switchView('dashboard');
  }
}

// ==================== DATA FETCHING ====================
function renderLoadingSkeletons() {
  const skeletonHtml = Array.from({ length: 3 }, () => '<div class="skeleton-card"></div>').join('');
  $('my-pinned-grid').innerHTML = skeletonHtml;
}

async function loadAllData() {
  if (state.isLoadingData) {
    renderLoadingSkeletons();
  }

  const [submissionsRes, pinnedRes, profilesRes, subjectsRes] = await Promise.all([
    supabase
      .from('submissions')
      .select(SUBMISSION_METADATA_COLUMNS)
      .order('created_at', { ascending: false }),
    supabase
      .from('submissions')
      .select(SUBMISSION_METADATA_COLUMNS)
      .eq('is_pinned', true)
      .order('created_at', { ascending: false }),
    supabase
      .from('profiles')
      .select('*')
      .order('points', { ascending: false }),
    supabase
      .from('subjects')
      .select('*')
      .order('course_code', { ascending: true }),
  ]);

  state.isLoadingData = false;

  if (submissionsRes.error) {
    console.error('[DIU Notes] Submissions query failed:', {
      status: submissionsRes.status,
      statusText: submissionsRes.statusText,
      code: submissionsRes.error.code,
      message: submissionsRes.error.message,
      details: submissionsRes.error.details,
      hint: submissionsRes.error.hint,
    });
    const statusTag = submissionsRes.status ? ` (HTTP ${submissionsRes.status})` : '';
    showToast(`Failed to load submissions${statusTag}: ${submissionsRes.error.message}`, 'error');
  } else {
    state.submissions = submissionsRes.data || [];
  }

  if (pinnedRes.error) {
    console.warn('[DIU Notes] Pinned query failed:', {
      status: pinnedRes.status,
      statusText: pinnedRes.statusText,
      code: pinnedRes.error.code,
      message: pinnedRes.error.message,
      details: pinnedRes.error.details,
      hint: pinnedRes.error.hint,
    });
    state.pinnedSubmissions = state.submissions.filter((s) => s.is_pinned);
  } else {
    state.pinnedSubmissions = pinnedRes.data || [];
  }

  if (profilesRes.error) {
    console.warn('[DIU Notes] Profiles query failed:', {
      status: profilesRes.status,
      statusText: profilesRes.statusText,
      code: profilesRes.error.code,
      message: profilesRes.error.message,
      details: profilesRes.error.details,
      hint: profilesRes.error.hint,
    });
    state.leaderboardProfiles = [];
  } else {
    state.leaderboardProfiles = profilesRes.data || [];
    if (state.user) {
      const freshMe = state.leaderboardProfiles.find((p) => p.id === state.user.id);
      if (freshMe) {
        state.profile = freshMe;
        updateAuthUI();
      }
    }
  }

  if (subjectsRes.error) {
    console.warn('[DIU Notes] Subjects query failed:', {
      status: subjectsRes.status,
      statusText: subjectsRes.statusText,
      code: subjectsRes.error.code,
      message: subjectsRes.error.message,
      details: subjectsRes.error.details,
      hint: subjectsRes.error.hint,
    });
    state.subjects = [];
  } else {
    state.subjects = subjectsRes.data || [];
  }

  populateUploadDatalists();
  renderAllViews();
  fetchLeaderboardData();
}

function getMatchingFixedSubjects(department, year, semester) {
  const dept = (department || '').trim().toLowerCase();
  const yr = (year || '').trim();
  const sem = (semester || '').trim();
  if (!dept || !yr || !sem) return [];

  return state.subjects.filter((s) =>
    (s.department || '').trim().toLowerCase() === dept &&
    (s.year || '').trim() === yr &&
    (s.semester || '').trim() === sem
  );
}

function getDatabaseDepartments() {
  const departments = new Map();
  const addDept = (raw) => {
    const val = String(raw ?? '').trim();
    if (!val) return;
    const key = val.toLowerCase();
    if (!departments.has(key)) {
      departments.set(key, val);
    }
  };

  state.subjects.forEach((subj) => addDept(subj.department));
  state.archiveTaxonomy.forEach((row) => addDept(row.department));
  state.submissions.forEach((s) => addDept(s.department));

  return [...departments.values()].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );
}

function populateUploadDepartmentDropdown(preselectDept = null) {
  const selectEl = $('up-department');
  if (!selectEl) return;

  const currentVal = preselectDept !== null ? preselectDept : selectEl.value;
  const departments = getDatabaseDepartments();

  if (departments.length === 0) {
    selectEl.innerHTML = '<option value="">No departments found in database</option>';
    selectEl.disabled = true;
    return;
  }

  selectEl.disabled = false;
  selectEl.innerHTML = [
    '<option value="">Select Department</option>',
    ...departments.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`),
  ].join('');

  if (currentVal) {
    const match = departments.find((d) => d.toLowerCase() === currentVal.trim().toLowerCase());
    selectEl.value = match || '';
  }
}

function populateUploadDatalists() {
  const departments = getDatabaseDepartments();
  const subjects = new Set();
  const topics = new Set();

  state.subjects.forEach((subj) => {
    if (subj.subject_name) subjects.add(subj.subject_name.trim());
  });

  state.archiveTaxonomy.forEach((row) => {
    if (row.subject) subjects.add(row.subject.trim());
    if (row.topic) topics.add(row.topic.trim());
  });

  state.submissions.forEach((s) => {
    if (s.subject) subjects.add(s.subject.trim());
    if (s.topic) topics.add(s.topic.trim());
  });

  $('list-departments').innerHTML = departments
    .map((d) => `<option value="${escapeHtml(d)}"></option>`)
    .join('');

  $('list-subjects').innerHTML = [...subjects]
    .sort()
    .map((subj) => `<option value="${escapeHtml(subj)}"></option>`)
    .join('');

  $('list-topics').innerHTML = [...topics]
    .sort()
    .map((t) => `<option value="${escapeHtml(t)}"></option>`)
    .join('');

  populateUploadDepartmentDropdown();
}

// ==================== NAVIGATION ====================
function switchView(viewName) {
  if (viewName === 'profile' && !state.user) {
    showToast('Please sign in with Google to view your profile.', 'info');
    return;
  }
  if (viewName === 'admin' && !isAdmin()) {
    showToast('Admin access required.', 'error');
    return;
  }

  if (state.currentView === 'viewer' && viewName !== 'viewer') {
    cleanupPdfViewer();
  }

  if (viewName === 'leaderboard' && state.currentView !== 'leaderboard' && state.currentView !== 'viewer') {
    state.previousView = state.currentView || 'dashboard';
  }

  state.currentView = viewName;
  document.body.classList.toggle('viewer-protected', viewName === 'viewer');

  document.querySelectorAll('.view').forEach((el) => {
    el.classList.toggle('hidden', el.id !== `view-${viewName}`);
    el.classList.toggle('active', el.id === `view-${viewName}`);
  });

  const navHighlight = viewName === 'viewer' ? state.previousView : viewName;
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    if (btn.classList.contains('sidebar-link')) {
      btn.classList.toggle('active', btn.dataset.nav === navHighlight);
    }
  });
  $('topbar-leaderboard-btn')?.classList.toggle('active', viewName === 'leaderboard');

  if (viewName !== 'viewer' && window.location.hash !== `#${viewName}`) {
    history.replaceState(null, '', `#${viewName}`);
  }

  $('user-dropdown').classList.add('hidden');
  closeMobileDrawer();
  if (viewName === 'leaderboard' && !state.leaderboardLoaded && !state.leaderboardLoading) {
    fetchLeaderboardData();
  }
  renderAllViews();
}

// ==================== SUBMISSION CARD RENDERER ====================
function buildSubmissionCardHtml(sub) {
  const fileLabel = getFileLabel(sub.file_type);
  const authorName = getAuthorName(sub);
  const isUpvoted = state.userUpvotes.has(sub.id);
  const isUserPinned = state.userPinnedNotes.has(sub.id);
  const isOwner = state.user && sub.user_id === state.user.id;

  const userPinBtn = `<button class="mini-action-btn ${isUserPinned ? 'active' : ''}" type="button" data-action="user-pin" data-id="${escapeHtml(sub.id)}" title="${isUserPinned ? 'Unpin note' : 'Pin note'}">${isUserPinned ? 'Unpin' : 'Pin'}</button>`;
  const deleteBtn = (isAdmin() || isOwner)
    ? `<button class="mini-action-btn danger" type="button" data-action="delete" data-id="${escapeHtml(sub.id)}">Delete</button>`
    : '';

  const pathLine = [sub.course_code || 'DIU', sub.exam_type || 'Exam', sub.subject]
    .filter(Boolean)
    .join(' · ');

  return `
    <article class="submission-card" data-submission-id="${escapeHtml(sub.id)}">
      <div class="card-row-top">
        <button class="card-title-btn" type="button" data-action="open" data-id="${escapeHtml(sub.id)}" title="${escapeHtml(sub.title)}">
          ${escapeHtml(sub.title)}
        </button>
        <div class="card-row-actions">
          ${userPinBtn}
          ${deleteBtn}
        </div>
      </div>

      <div class="card-path-line" data-action="open" data-id="${escapeHtml(sub.id)}" title="${escapeHtml(pathLine)}">
        ${escapeHtml(pathLine)}
      </div>

      <div class="card-row-bottom">
        <div class="card-pills">
          <span class="mono-pill">${escapeHtml(fileLabel)}</span>
          <span class="mono-pill">${formatBytes(sub.file_size_bytes)}</span>
          ${isUserPinned ? '<span class="mono-pill accent">PINNED</span>' : ''}
        </div>
        <div class="card-meta-right">
          <span class="card-author-name" title="${escapeHtml(authorName)}">${escapeHtml(authorName)}</span>
          <button
            class="upvote-btn ${isUpvoted ? 'upvoted' : ''}"
            type="button"
            data-action="upvote"
            data-id="${escapeHtml(sub.id)}"
            ${isOwner ? 'disabled title="Cannot upvote own submission"' : 'title="Upvote"'}
          >
            <span>&#9650;</span>
            <span>${Number(sub.upvotes_count || 0)}</span>
          </button>
        </div>
      </div>
    </article>
  `;
}

// ==================== DASHBOARD VIEW ====================
function matchesFilter(sub, query, fileType) {
  if (fileType && fileType !== 'all' && sub.file_type !== fileType) {
    return false;
  }
  const q = (query || '').trim().toLowerCase();
  if (!q) return true;

  return (
    (sub.title || '').toLowerCase().includes(q) ||
    (sub.course_code || '').toLowerCase().includes(q) ||
    (sub.subject || '').toLowerCase().includes(q) ||
    (sub.topic || '').toLowerCase().includes(q)
  );
}

function renderDashboard() {
  $('stat-total-files').textContent = String(state.submissions.length);
  $('stat-contributors').textContent = String(state.leaderboardProfiles.length);

  // Overview user quotas
  const overviewQuotasEl = $('overview-user-quotas');
  if (state.user) {
    overviewQuotasEl.classList.remove('hidden');
    const mySubs = state.submissions.filter((s) => s.user_id === state.user.id);
    const cutoff24h = Date.now() - 24 * 60 * 60 * 1000;
    const dailyCount = mySubs.filter((s) => new Date(s.created_at).getTime() >= cutoff24h).length;
    const totalCount = mySubs.length;

    if (isAdmin()) {
      $('overview-daily-text').textContent = 'Unlimited';
      $('overview-total-text').textContent = 'Unlimited';
      $('overview-daily-bar').style.width = '100%';
      $('overview-total-bar').style.width = '100%';
    } else {
      $('overview-daily-text').textContent = `${dailyCount} / ${DAILY_UPLOAD_LIMIT}`;
      $('overview-total-text').textContent = `${totalCount} / ${TOTAL_UPLOAD_LIMIT}`;
      $('overview-daily-bar').style.width = `${Math.min(100, (dailyCount / DAILY_UPLOAD_LIMIT) * 100)}%`;
      $('overview-total-bar').style.width = `${Math.min(100, (totalCount / TOTAL_UPLOAD_LIMIT) * 100)}%`;
    }
  } else {
    overviewQuotasEl.classList.add('hidden');
  }

  // Apply Grid vs List mode
  const isList = state.dashboardViewMode === 'list';
  $('my-pinned-grid').classList.toggle('list-mode', isList);
  $('dashboard-feed-grid').classList.toggle('list-mode', isList);
  $('view-mode-grid').classList.toggle('active', !isList);
  $('view-mode-list').classList.toggle('active', isList);

  const q = state.searchQuery;
  const type = state.fileTypeFilter;
  const isFiltering = Boolean(q.trim()) || type !== 'all';

  // Personal per-user pinned notes (public.pinned_notes)
  const myPinnedRow = $('overview-my-pinned-row');
  const myPinnedSection = $('my-pinned-section');
  myPinnedSection.classList.remove('hidden');

  if (state.user) {
    myPinnedRow.classList.remove('hidden');
    const myPinnedAll = state.submissions.filter((s) => state.userPinnedNotes.has(s.id));
    $('stat-my-pinned-files').textContent = String(myPinnedAll.length);
    const filteredMyPinned = myPinnedAll.filter((s) => matchesFilter(s, q, type));
    if (filteredMyPinned.length === 0) {
      $('my-pinned-grid').innerHTML = '<div class="empty-state">No pinned notes</div>';
    } else {
      $('my-pinned-grid').innerHTML = filteredMyPinned.map(buildSubmissionCardHtml).join('');
    }
  } else {
    myPinnedRow.classList.add('hidden');
    $('my-pinned-grid').innerHTML = '<div class="empty-state">Sign in to pin notes</div>';
  }

  // Only show search/filter results on Dashboard (no Recent feed)
  const feedSection = $('dashboard-feed-section');
  if (isFiltering) {
    feedSection.classList.remove('hidden');
    const filteredFeed = state.submissions.filter((s) => matchesFilter(s, q, type));
    $('feed-section-title').textContent = 'Results';
    if (filteredFeed.length === 0) {
      $('dashboard-feed-grid').innerHTML = '<div class="empty-state">No files found</div>';
    } else {
      $('dashboard-feed-grid').innerHTML = filteredFeed.map(buildSubmissionCardHtml).join('');
    }
  } else {
    feedSection.classList.add('hidden');
    $('dashboard-feed-grid').innerHTML = '';
  }
}

// ==================== FOLDER EXPLORER VIEW ====================
function sortFolderNames(names, levelKey) {
  const orderMap = {
    year: YEAR_ORDER,
    semester: SEMESTER_ORDER,
    exam_type: EXAM_ORDER,
  }[levelKey];

  return [...names].sort((a, b) => {
    if (orderMap) {
      const idxA = orderMap.indexOf(a);
      const idxB = orderMap.indexOf(b);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
    }
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  });
}

// ==================== ARCHIVE TAXONOMY & TOPIC CACHE ====================
function normalizeTaxonomyRow(row) {
  return {
    department: String(row?.department ?? '').trim(),
    year: String(row?.year ?? '').trim(),
    semester: String(row?.semester ?? '').trim(),
    subject: String(row?.subject ?? '').trim(),
    course_code: String(row?.course_code ?? '').trim(),
    exam_type: String(row?.exam_type ?? '').trim(),
    topic: String(row?.topic ?? '').trim(),
    files_count: Number(row?.files_count ?? 1) || 0,
  };
}

function buildTaxonomyFromSubmissions(rows) {
  const buckets = new Map();
  (rows || []).forEach((row) => {
    const norm = normalizeTaxonomyRow({ ...row, files_count: 1 });
    const key = [
      norm.department,
      norm.year,
      norm.semester,
      norm.subject,
      norm.exam_type,
      norm.topic,
    ].join('\u001f');
    const existing = buckets.get(key);
    if (existing) {
      existing.files_count += 1;
      if (!existing.course_code && norm.course_code) {
        existing.course_code = norm.course_code;
      }
    } else {
      buckets.set(key, norm);
    }
  });
  return [...buckets.values()];
}

function computeTaxonomySignature(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '[]';
  return rows
    .map((r) => `${r.department}|${r.year}|${r.semester}|${r.subject}|${r.course_code}|${r.exam_type}|${r.topic}|${r.files_count}`)
    .sort()
    .join('\n');
}

function setTaxonomySyncUI(syncing) {
  state.archiveTaxonomySyncing = Boolean(syncing);
  $('explorer-sync-indicator')?.classList.toggle('hidden', !state.archiveTaxonomySyncing);
  $('explorer-refresh-btn')?.classList.toggle('spinning', state.archiveTaxonomySyncing);
}

function sanitizeSubmissionForCache(sub) {
  if (!sub || typeof sub !== 'object') return sub;
  const copy = { ...sub };
  delete copy.code_content;
  return copy;
}

function computeTopicFilesSignature(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '[]';
  return rows
    .map((s) => `${s.id}|${s.title}|${s.file_type}|${s.file_size_bytes}|${s.upvotes_count}|${s.is_pinned}|${s.created_at}|${s.topic}`)
    .join('\n');
}

function hydrateArchiveTaxonomyFromCache() {
  const cached = loadCache(TAXONOMY_CACHE_KEY);
  if (cached && Array.isArray(cached.data)) {
    const normalized = cached.data.map(normalizeTaxonomyRow);
    state.archiveTaxonomy = normalized;
    state.archiveTaxonomySignature = computeTaxonomySignature(normalized);
    state.archiveTaxonomyLoaded = true;
    return true;
  }
  return false;
}

async function fetchArchiveTaxonomy({ force = false } = {}) {
  if (state.archiveTaxonomySyncing && !force) return state.archiveTaxonomy;

  setTaxonomySyncUI(true);
  try {
    let rows = null;
    const rpcRes = await supabase.rpc('get_archive_taxonomy');

    if (!rpcRes.error && Array.isArray(rpcRes.data)) {
      rows = rpcRes.data.map(normalizeTaxonomyRow);
    } else {
      console.warn('[DIU Notes] get_archive_taxonomy RPC unavailable, falling back to lightweight select:', rpcRes.error?.message || rpcRes.error);
      const fallbackRes = await supabase
        .from('submissions')
        .select('department, year, semester, subject, course_code, exam_type, topic');

      if (fallbackRes.error) {
        console.error('[DIU Notes] Fallback taxonomy query failed:', fallbackRes.error.message);
        if (force) {
          showToast(`Failed to refresh folders: ${fallbackRes.error.message}`, 'error');
        }
        return state.archiveTaxonomy;
      }
      rows = buildTaxonomyFromSubmissions(fallbackRes.data || []);
    }

    const nextSig = computeTaxonomySignature(rows);
    const changed = nextSig !== state.archiveTaxonomySignature || !state.archiveTaxonomyLoaded;

    state.archiveTaxonomy = rows;
    state.archiveTaxonomySignature = nextSig;
    state.archiveTaxonomyLoaded = true;
    saveCache(TAXONOMY_CACHE_KEY, rows);

    if (changed) {
      populateUploadDatalists();
      if (state.currentView === 'explorer') {
        renderExplorer();
      }
    } else if (force && state.currentView === 'explorer') {
      renderExplorer();
    }

    return rows;
  } catch (err) {
    console.warn('[DIU Notes] Archive taxonomy refresh error:', err?.message || err);
    return state.archiveTaxonomy;
  } finally {
    setTaxonomySyncUI(false);
  }
}

function getCachedTopicFiles(pathObj) {
  const topicKey = buildTopicCacheKey(pathObj);
  if (state.topicFilesMap.has(topicKey)) {
    return state.topicFilesMap.get(topicKey);
  }

  const cached = loadCache(topicKey);
  if (cached && Array.isArray(cached.data)) {
    const cleanRows = cached.data.map(sanitizeSubmissionForCache);
    state.topicFilesMap.set(topicKey, cleanRows);
    return cleanRows;
  }

  return null;
}

function isExplorerAtTopic(pathObj) {
  if (getExplorerDepth() !== HIERARCHY_LEVELS.length) return false;
  return HIERARCHY_LEVELS.every((lvl) => (state.explorerPath[lvl.key] || '').trim() === (pathObj[lvl.key] || '').trim());
}

async function fetchTopicFiles(pathObj, { force = false, silent = false } = {}) {
  const topicKey = buildTopicCacheKey(pathObj);
  if (state.topicFilesLoading.has(topicKey) && !force) return state.topicFilesMap.get(topicKey) || null;

  state.topicFilesLoading.add(topicKey);
  if (!silent && isExplorerAtTopic(pathObj)) {
    setTaxonomySyncUI(true);
  }

  try {
    const { data, error } = await supabase
      .from('submissions')
      .select(SUBMISSION_METADATA_COLUMNS)
      .eq('department', pathObj.department)
      .eq('year', pathObj.year)
      .eq('semester', pathObj.semester)
      .eq('subject', pathObj.subject)
      .eq('exam_type', pathObj.exam_type)
      .eq('topic', pathObj.topic)
      .order('created_at', { ascending: false });

    if (error) {
      console.warn('[DIU Notes] Topic files fetch failed:', error.message);
      if (force && !silent) {
        showToast(`Failed to refresh topic files: ${error.message}`, 'error');
      }
      return state.topicFilesMap.get(topicKey) || null;
    }

    const cleanRows = (data || []).map(sanitizeSubmissionForCache);
    const prevRows = state.topicFilesMap.get(topicKey);
    const changed = !prevRows || computeTopicFilesSignature(prevRows) !== computeTopicFilesSignature(cleanRows);

    state.topicFilesMap.set(topicKey, cleanRows);
    saveCache(topicKey, cleanRows);

    if (!silent && state.currentView === 'explorer' && isExplorerAtTopic(pathObj) && (changed || force)) {
      renderExplorer();
    }

    return cleanRows;
  } catch (err) {
    console.warn('[DIU Notes] Topic files fetch error:', err?.message || err);
    return state.topicFilesMap.get(topicKey) || null;
  } finally {
    state.topicFilesLoading.delete(topicKey);
    if (!silent && !state.topicFilesLoading.size) {
      setTaxonomySyncUI(false);
    }
  }
}

async function prefetchSubjectTopics(pathObj) {
  const { department, year, semester, subject } = pathObj || {};
  if (!department || !year || !semester || !subject) return;

  const subjectKey = `${department}|${year}|${semester}|${subject}`.toLowerCase();
  if (state.prefetchedSubjects.has(subjectKey)) return;
  state.prefetchedSubjects.add(subjectKey);

  // Gather distinct (exam_type, topic) pairs under this subject from in-memory taxonomy
  const topicTargets = [];
  const seen = new Set();

  state.archiveTaxonomy.forEach((row) => {
    if (
      row.department === department &&
      row.year === year &&
      row.semester === semester &&
      row.subject === subject &&
      row.exam_type &&
      row.topic
    ) {
      const target = {
        department,
        year,
        semester,
        subject,
        exam_type: row.exam_type,
        topic: row.topic,
      };
      const cacheKey = buildTopicCacheKey(target);
      if (seen.has(cacheKey)) return;
      seen.add(cacheKey);

      // Only prefetch topics not already in memory or localStorage
      if (!state.topicFilesMap.has(cacheKey) && !loadCache(cacheKey)) {
        topicTargets.push(target);
      }
    }
  });

  const queue = topicTargets.slice(0, ARCHIVE_PREFETCH_MAX_TOPICS);
  if (queue.length === 0) return;

  let cursor = 0;
  const runWorker = async () => {
    while (cursor < queue.length) {
      const idx = cursor;
      cursor += 1;
      await fetchTopicFiles(queue[idx], { silent: true });
    }
  };

  const workers = Array.from(
    { length: Math.min(ARCHIVE_PREFETCH_CONCURRENCY, queue.length) },
    () => runWorker()
  );
  await Promise.all(workers);
}

function invalidateArchiveCaches({ affectedPaths = [], clearAllTopics = false } = {}) {
  removeCache(TAXONOMY_CACHE_KEY);
  state.prefetchedSubjects.clear();
  state.lastRevalidatedTopicKey = '';

  if (clearAllTopics) {
    clearTopicFileCaches();
    state.topicFilesMap.clear();
  } else {
    affectedPaths.forEach((p) => {
      if (!p) return;
      const key = buildTopicCacheKey(p);
      removeCache(key);
      state.topicFilesMap.delete(key);
    });
  }
}

function getExplorerDepth() {
  let depth = 0;
  for (const level of HIERARCHY_LEVELS) {
    if (state.explorerPath[level.key]) {
      depth += 1;
    } else {
      break;
    }
  }
  return depth;
}

function setExplorerLevel(depthIndex, value) {
  for (let i = depthIndex; i < HIERARCHY_LEVELS.length; i++) {
    state.explorerPath[HIERARCHY_LEVELS[i].key] = i === depthIndex ? value : null;
  }
  if (depthIndex < HIERARCHY_LEVELS.length - 1) {
    state.lastRevalidatedTopicKey = '';
  }
  renderExplorer();
}

function resetExplorer() {
  HIERARCHY_LEVELS.forEach((lvl) => {
    state.explorerPath[lvl.key] = null;
  });
  state.explorerTypeFilter = 'all';
  state.lastRevalidatedTopicKey = '';
  renderExplorer();
}

function renderExplorer() {
  const depth = getExplorerDepth();
  $('explorer-back-btn').classList.toggle('hidden', depth === 0);
  $('explorer-reset-btn').classList.toggle('hidden', depth === 0);

  // Build Breadcrumb Trail
  const crumbs = [];
  if (depth === 0) {
    crumbs.push(`<li class="breadcrumb-item"><span class="breadcrumb-current">All</span></li>`);
  } else {
    crumbs.push(`
      <li class="breadcrumb-item">
        <button class="breadcrumb-btn" type="button" data-crumb-depth="-1">All</button>
      </li>
    `);
  }

  for (let i = 0; i < depth; i++) {
    const key = HIERARCHY_LEVELS[i].key;
    const val = state.explorerPath[key];
    const isLast = i === depth - 1;
    crumbs.push(`<li class="breadcrumb-item"><span class="breadcrumb-sep">/</span>${
      isLast
        ? `<span class="breadcrumb-current">${escapeHtml(val)}</span>`
        : `<button class="breadcrumb-btn" type="button" data-crumb-depth="${i}">${escapeHtml(val)}</button>`
    }</li>`);
  }
  $('explorer-breadcrumb').innerHTML = crumbs.join('');

  const typePillsEl = $('explorer-type-pills');

  // Show full loading skeleton only on first visit with zero cached taxonomy and no subjects yet
  if (depth < HIERARCHY_LEVELS.length && !state.archiveTaxonomyLoaded && state.archiveTaxonomy.length === 0 && state.subjects.length === 0) {
    typePillsEl.classList.add('hidden');
    $('explorer-level-label').textContent = HIERARCHY_LEVELS[depth].stepLabel;
    $('explorer-grid').innerHTML = Array.from({ length: 6 }, () => '<div class="skeleton-card"></div>').join('');
    return;
  }

  if (depth < HIERARCHY_LEVELS.length) {
    typePillsEl.classList.add('hidden');
    const level = HIERARCHY_LEVELS[depth];
    $('explorer-level-label').textContent = level.stepLabel;

    // Derive folder tree directly from in-memory taxonomy (zero extra Supabase query)
    const scopedTaxonomy = state.archiveTaxonomy.filter((row) => {
      for (let i = 0; i < depth; i++) {
        const key = HIERARCHY_LEVELS[i].key;
        if ((row[key] || '').trim() !== state.explorerPath[key]) {
          return false;
        }
      }
      return true;
    });

    const folderCounts = new Map();
    const courseCodeBySubject = new Map();

    scopedTaxonomy.forEach((row) => {
      const folderVal = (row[level.key] || 'Uncategorized').trim();
      folderCounts.set(folderVal, (folderCounts.get(folderVal) || 0) + (Number(row.files_count) || 0));
      if (depth === 3 && row.course_code && !courseCodeBySubject.has(folderVal)) {
        courseCodeBySubject.set(folderVal, row.course_code.trim());
      }
    });

    // Merge public.subjects so empty fixed folders stay visible at depths 0..3
    const scopedFixedSubjects = state.subjects.filter((subj) => {
      if (state.explorerPath.department && (subj.department || '').trim().toLowerCase() !== state.explorerPath.department.trim().toLowerCase()) {
        return false;
      }
      if (state.explorerPath.year && (subj.year || '').trim() !== state.explorerPath.year) {
        return false;
      }
      if (state.explorerPath.semester && (subj.semester || '').trim() !== state.explorerPath.semester) {
        return false;
      }
      return true;
    });

    if (depth < 3) {
      scopedFixedSubjects.forEach((subj) => {
        const val = (subj[level.key] || '').trim();
        if (val && !folderCounts.has(val)) {
          folderCounts.set(val, 0);
        }
      });
    } else if (depth === 3) {
      scopedFixedSubjects.forEach((subj) => {
        const subjName = (subj.subject_name || '').trim();
        if (!subjName) return;
        courseCodeBySubject.set(subjName, (subj.course_code || '').trim());
        if (!folderCounts.has(subjName)) {
          folderCounts.set(subjName, 0);
        }
      });
    }

    // Silently prefetch the first few topics when entering a subject view
    if (depth === 4 && state.explorerPath.subject) {
      prefetchSubjectTopics(state.explorerPath);
    }

    const sortedFolders = sortFolderNames(folderCounts.keys(), level.key);

    if (sortedFolders.length === 0) {
      $('explorer-grid').innerHTML = '<div class="empty-state">No folders</div>';
      return;
    }

    $('explorer-grid').innerHTML = sortedFolders
      .map((folderName) => {
        const fileCount = folderCounts.get(folderName) || 0;
        const courseCode = depth === 3 ? courseCodeBySubject.get(folderName) : '';
        const countLabel = `${fileCount} ${fileCount === 1 ? 'file' : 'files'}`;

        return `
          <button class="folder-card" type="button" data-folder-depth="${depth}" data-folder-name="${escapeHtml(folderName)}">
            <div class="folder-card-left">
              <div class="folder-icon-box" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
              </div>
              <div class="folder-info">
                <div class="folder-name">${escapeHtml(folderName)}</div>
                ${courseCode ? `<div class="folder-meta">${escapeHtml(courseCode)}</div>` : ''}
              </div>
            </div>
            <div class="folder-card-right">
              <span class="mono-pill">${countLabel}</span>
              <svg class="folder-arrow" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
            </div>
          </button>
        `;
      })
      .join('');
  } else {
    // Level 6: Files inside Topic (cached in localStorage, silently revalidated)
    typePillsEl.classList.remove('hidden');
    typePillsEl.querySelectorAll('.pill').forEach((pill) => {
      pill.classList.toggle('active', pill.dataset.type === state.explorerTypeFilter);
    });

    const cachedFiles = getCachedTopicFiles(state.explorerPath);
    const topicKey = buildTopicCacheKey(state.explorerPath);

    if (cachedFiles === null) {
      $('explorer-level-label').textContent = state.explorerPath.topic;
      $('explorer-grid').innerHTML = Array.from({ length: 3 }, () => '<div class="skeleton-card"></div>').join('');
      if (!state.topicFilesLoading.has(topicKey)) {
        fetchTopicFiles(state.explorerPath);
      }
      return;
    }

    const filteredFiles = cachedFiles.filter(
      (s) => state.explorerTypeFilter === 'all' || s.file_type === state.explorerTypeFilter
    );

    $('explorer-level-label').textContent = `${state.explorerPath.topic} (${filteredFiles.length})`;

    if (filteredFiles.length === 0) {
      $('explorer-grid').innerHTML = '<div class="empty-state">No files found</div>';
    } else {
      $('explorer-grid').innerHTML = filteredFiles.map(buildSubmissionCardHtml).join('');
    }

    // Silent stale-while-revalidate refresh once per topic entry (avoids extra queries on filter pill toggles)
    if (state.lastRevalidatedTopicKey !== topicKey && !state.topicFilesLoading.has(topicKey)) {
      state.lastRevalidatedTopicKey = topicKey;
      fetchTopicFiles(state.explorerPath);
    }
  }
}

// ==================== LEADERBOARD VIEW ====================
function getUploadCountsByUser() {
  const counts = new Map();
  state.submissions.forEach((s) => {
    counts.set(s.user_id, (counts.get(s.user_id) || 0) + 1);
  });
  return counts;
}

async function fetchLeaderboardData(forceRefresh = false) {
  if (state.leaderboardLoading && !forceRefresh) return;
  state.leaderboardLoading = true;
  $('leaderboard-refresh-btn')?.classList.add('spinning');
  if (state.currentView === 'leaderboard') {
    renderLeaderboard();
  }

  try {
    const [monthlyRes, allTimeRes] = await Promise.all([
      supabase.rpc('get_monthly_leaderboard', { limit_count: 25 }),
      supabase.rpc('get_all_time_leaderboard', { limit_count: 25 }),
    ]);

    if (monthlyRes.error) {
      console.warn('[DIU Notes] get_monthly_leaderboard RPC failed:', monthlyRes.error.message);
      if (state.currentView === 'leaderboard') {
        showToast(`Monthly leaderboard error: ${monthlyRes.error.message}`, 'error');
      }
    } else {
      state.leaderboardMonthly = monthlyRes.data || [];
    }

    if (allTimeRes.error) {
      console.warn('[DIU Notes] get_all_time_leaderboard RPC failed:', allTimeRes.error.message);
      if (state.currentView === 'leaderboard') {
        showToast(`All-time leaderboard error: ${allTimeRes.error.message}`, 'error');
      }
    } else {
      state.leaderboardAllTime = allTimeRes.data || [];
    }

    state.leaderboardLoaded = true;
  } finally {
    state.leaderboardLoading = false;
    $('leaderboard-refresh-btn')?.classList.remove('spinning');
    if (state.currentView === 'leaderboard') {
      renderLeaderboard();
    }
  }
}

function renderLeaderboard() {
  const isMonthly = state.leaderboardScope === 'monthly';

  // Update segmented toggle buttons
  $('lb-tab-monthly')?.classList.toggle('active', isMonthly);
  $('lb-tab-monthly')?.setAttribute('aria-selected', String(isMonthly));
  $('lb-tab-all-time')?.classList.toggle('active', !isMonthly);
  $('lb-tab-all-time')?.setAttribute('aria-selected', String(!isMonthly));

  // Update active scope subtitle
  const subtitleEl = $('leaderboard-scope-subtitle');
  if (subtitleEl) {
    subtitleEl.textContent = isMonthly
      ? new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
      : 'Cumulative contributor rankings';
  }

  const podiumEl = $('leaderboard-podium');
  const rowsEl = $('leaderboard-rows');
  const emptyEl = $('leaderboard-empty');

  if (state.leaderboardLoading) {
    emptyEl.classList.add('hidden');
    podiumEl.innerHTML = Array.from({ length: 3 }, () => '<div class="lb-skeleton-card"></div>').join('');
    rowsEl.innerHTML = Array.from({ length: 4 }, () => '<div class="lb-skeleton-row"></div>').join('');
    return;
  }

  const entries = isMonthly ? state.leaderboardMonthly : state.leaderboardAllTime;
  if (!entries || entries.length === 0) {
    podiumEl.innerHTML = '';
    rowsEl.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');

  const formatEntryMeta = (entry) => {
    const uploads = Number(entry.uploads_count || 0);
    const upvotes = Number(entry.upvotes_count || 0);
    const uploadsLabel = `${uploads} ${uploads === 1 ? 'upload' : 'uploads'}`;
    if (!isMonthly) return uploadsLabel;
    const upvotesLabel = `${upvotes} ${upvotes === 1 ? 'upvote' : 'upvotes'}`;
    return `${uploadsLabel} · ${upvotesLabel}`;
  };

  const getEntryPoints = (entry) =>
    isMonthly ? Number(entry.monthly_points || 0) : Number(entry.all_time_points || 0);

  const topThree = entries.slice(0, 3);
  podiumEl.innerHTML = topThree
    .map((entry, idx) => {
      const rank = idx + 1;
      const name = entry.full_name || 'DIU Contributor';
      const avatar = getSafeAvatar(entry.avatar_url, name);
      const isSelf = Boolean(state.user && entry.id === state.user.id);
      const isAdminRole = entry.role === 'admin';
      const points = getEntryPoints(entry);

      return `
        <article class="lb-podium-card rank-${rank} ${isSelf ? 'is-self' : ''}">
          <div class="lb-podium-top">
            <span class="lb-rank-pill ${rank === 1 ? 'rank-1' : ''}">#${rank}</span>
            <span class="lb-points-pill">${points} pts</span>
          </div>
          <div class="lb-user-block">
            <img class="lb-avatar" src="${escapeHtml(avatar)}" alt="${escapeHtml(name)}" data-avatar-name="${escapeHtml(name)}" />
            <div class="lb-user-meta">
              <div class="lb-name-line">
                <span class="lb-user-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
                ${isSelf ? '<span class="lb-you-pill">You</span>' : ''}
                ${isAdminRole ? '<span class="mono-pill accent">Admin</span>' : ''}
              </div>
              <div class="lb-stats-line">${escapeHtml(formatEntryMeta(entry))}</div>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  const rest = entries.slice(3);
  rowsEl.innerHTML = rest
    .map((entry, idx) => {
      const rank = idx + 4;
      const name = entry.full_name || 'DIU Contributor';
      const avatar = getSafeAvatar(entry.avatar_url, name);
      const isSelf = Boolean(state.user && entry.id === state.user.id);
      const isAdminRole = entry.role === 'admin';
      const points = getEntryPoints(entry);

      return `
        <div class="lb-row ${isSelf ? 'is-self' : ''}">
          <div class="lb-row-left">
            <span class="lb-row-rank">#${rank}</span>
            <img class="avatar-sm" src="${escapeHtml(avatar)}" alt="${escapeHtml(name)}" data-avatar-name="${escapeHtml(name)}" />
            <div class="lb-name-line">
              <span class="lb-user-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
              ${isSelf ? '<span class="lb-you-pill">You</span>' : ''}
              ${isAdminRole ? '<span class="mono-pill accent">Admin</span>' : ''}
            </div>
          </div>
          <div class="lb-row-right">
            <span class="lb-row-stats">${escapeHtml(formatEntryMeta(entry))}</span>
            <span class="lb-points-pill">${points} pts</span>
          </div>
        </div>
      `;
    })
    .join('');
}

// ==================== PROFILE VIEW ====================
function renderProfile() {
  if (!state.user) return;

  const name = state.profile?.full_name || state.user.user_metadata?.full_name || 'DIU Student';
  const email = state.profile?.email || state.user.email || '';
  const role = state.profile?.role || 'user';
  const points = Number(state.profile?.points || 0);
  const avatar = getSafeAvatar(state.profile?.avatar_url || state.user.user_metadata?.avatar_url, name);

  const profileAvatarEl = $('profile-avatar');
  profileAvatarEl.src = avatar;
  profileAvatarEl.onerror = () => { profileAvatarEl.src = makeInitialsAvatar(name); };

  $('profile-name').textContent = name;
  $('profile-email').textContent = email;
  const roleBadge = $('profile-role-badge');
  roleBadge.textContent = role;
  roleBadge.className = `mono-pill ${role === 'admin' ? 'accent' : ''}`;
  $('profile-points').textContent = String(points);

  const mySubmissions = state.submissions.filter((s) => s.user_id === state.user.id);
  const cutoff24h = Date.now() - 24 * 60 * 60 * 1000;
  const uploadsLast24h = mySubmissions.filter((s) => new Date(s.created_at).getTime() >= cutoff24h).length;
  const totalUploads = mySubmissions.length;

  const adminUser = role === 'admin';
  $('quota-admin-badge').classList.toggle('hidden', !adminUser);
  $('quota-bars').classList.toggle('hidden', adminUser);

  if (!adminUser) {
    $('quota-daily-text').textContent = `${uploadsLast24h} / ${DAILY_UPLOAD_LIMIT}`;
    $('quota-total-text').textContent = `${totalUploads} / ${TOTAL_UPLOAD_LIMIT}`;
    $('quota-daily-bar').style.width = `${Math.min(100, (uploadsLast24h / DAILY_UPLOAD_LIMIT) * 100)}%`;
    $('quota-total-bar').style.width = `${Math.min(100, (totalUploads / TOTAL_UPLOAD_LIMIT) * 100)}%`;
  }

  if (mySubmissions.length === 0) {
    $('profile-submissions-tbody').innerHTML = `
      <tr><td colspan="6" style="text-align:center; padding:24px; color:var(--text-secondary);">No submissions</td></tr>
    `;
    return;
  }

  $('profile-submissions-tbody').innerHTML = mySubmissions
    .map((s) => {
      const path = `${s.department} / ${s.subject} / ${s.exam_type} / ${s.topic}`;
      return `
        <tr>
          <td>
            <div>${escapeHtml(s.title)}</div>
            <div class="mono-text" style="font-size:11px; color:var(--text-secondary);">${escapeHtml(s.course_code || '')}</div>
          </td>
          <td style="font-size:12px; color:var(--text-secondary);">${escapeHtml(path)}</td>
          <td><span class="mono-pill">${escapeHtml(getFileLabel(s.file_type))}</span></td>
          <td class="num-col">${Number(s.upvotes_count || 0)}</td>
          <td style="white-space:nowrap; color:var(--text-secondary);">${formatDate(s.created_at)}</td>
          <td class="actions-col">
            <button class="mini-action-btn" type="button" data-action="open" data-id="${escapeHtml(s.id)}">View</button>
            <button class="mini-action-btn" type="button" data-action="edit" data-id="${escapeHtml(s.id)}">Edit</button>
            <button class="mini-action-btn danger" type="button" data-action="delete" data-id="${escapeHtml(s.id)}">Delete</button>
          </td>
        </tr>
      `;
    })
    .join('');
}

// ==================== ADMIN VIEW ====================
function renderAdmin() {
  if (!isAdmin()) return;

  const isUploadsTab = state.adminTab === 'uploads';
  const isUsersTab = state.adminTab === 'users';
  const isSubjectsTab = state.adminTab === 'subjects';

  $('admin-panel-uploads').classList.toggle('hidden', !isUploadsTab);
  $('admin-panel-users').classList.toggle('hidden', !isUsersTab);
  $('admin-panel-subjects').classList.toggle('hidden', !isSubjectsTab);

  document.querySelectorAll('[data-admin-tab]').forEach((btn) => {
    const active = btn.dataset.adminTab === state.adminTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  if (isUploadsTab) {
    if (state.submissions.length === 0) {
      $('admin-uploads-tbody').innerHTML = `
        <tr><td colspan="6" style="text-align:center; padding:24px; color:var(--text-secondary);">No submissions</td></tr>
      `;
    } else {
      $('admin-uploads-tbody').innerHTML = state.submissions
        .slice(0, 60)
        .map((s) => {
          const path = `${s.department} / ${s.year} / ${s.semester} / ${s.subject}`;
          return `
            <tr>
              <td>
                <div>${escapeHtml(s.title)}</div>
                <div class="mono-text" style="font-size:11px; color:var(--text-secondary);">${escapeHtml(s.course_code)} &middot; ${formatDate(s.created_at)}</div>
              </td>
              <td style="color:var(--text-secondary);">${escapeHtml(getAuthorName(s))}</td>
              <td style="font-size:12px; color:var(--text-secondary);">${escapeHtml(path)}</td>
              <td><span class="mono-pill">${escapeHtml(getFileLabel(s.file_type))}</span></td>
              <td>${s.is_pinned ? '<span class="mono-pill accent">PINNED</span>' : '<span style="color:var(--text-muted); font-size:12px;">—</span>'}</td>
              <td class="actions-col">
                <button class="mini-action-btn" type="button" data-action="open" data-id="${escapeHtml(s.id)}">View</button>
                <button class="mini-action-btn ${s.is_pinned ? 'active' : ''}" type="button" data-action="pin" data-id="${escapeHtml(s.id)}">${s.is_pinned ? 'Unpin' : 'Pin'}</button>
                <button class="mini-action-btn danger" type="button" data-action="delete" data-id="${escapeHtml(s.id)}">Delete</button>
              </td>
            </tr>
          `;
        })
        .join('');
    }
  } else if (isUsersTab) {
    const uploadCounts = getUploadCountsByUser();
    $('admin-users-tbody').innerHTML = state.leaderboardProfiles
      .map((p) => {
        const name = p.full_name || 'DIU User';
        const avatar = getSafeAvatar(p.avatar_url, name);
        return `
          <tr>
            <td>
              <div class="table-user">
                <img class="avatar-sm" src="${escapeHtml(avatar)}" alt="${escapeHtml(name)}" data-avatar-name="${escapeHtml(name)}" />
                <span>${escapeHtml(name)}</span>
              </div>
            </td>
            <td style="color:var(--text-secondary);">${escapeHtml(p.email || '—')}</td>
            <td><span class="mono-pill ${p.role === 'admin' ? 'accent' : ''}">${escapeHtml(p.role || 'user')}</span></td>
            <td class="num-col">${uploadCounts.get(p.id) || 0}</td>
            <td class="num-col">${Number(p.points || 0)}</td>
            <td style="color:var(--text-secondary);">${formatDate(p.created_at)}</td>
          </tr>
        `;
      })
      .join('');
  } else if (isSubjectsTab) {
    if (state.subjects.length === 0) {
      $('admin-subjects-tbody').innerHTML = `
        <tr><td colspan="6" style="text-align:center; padding:24px; color:var(--text-secondary);">No subjects</td></tr>
      `;
    } else {
      const sortedSubjects = [...state.subjects].sort((a, b) => {
        return (
          (a.department || '').localeCompare(b.department || '') ||
          YEAR_ORDER.indexOf(a.year) - YEAR_ORDER.indexOf(b.year) ||
          SEMESTER_ORDER.indexOf(a.semester) - SEMESTER_ORDER.indexOf(b.semester) ||
          (a.course_code || '').localeCompare(b.course_code || '')
        );
      });

      $('admin-subjects-tbody').innerHTML = sortedSubjects
        .map((subj) => `
          <tr>
            <td><strong>${escapeHtml(subj.course_code)}</strong></td>
            <td>${escapeHtml(subj.subject_name)}</td>
            <td>${escapeHtml(subj.department)}</td>
            <td>${escapeHtml(subj.year)}</td>
            <td>${escapeHtml(subj.semester)}</td>
            <td class="actions-col">
              <button class="mini-action-btn danger" type="button" data-action="delete-subject" data-id="${escapeHtml(subj.id)}">Delete</button>
            </td>
          </tr>
        `)
        .join('');
    }
  }
}

async function handleAdminSubjectSubmit(event) {
  event.preventDefault();
  if (!isAdmin()) return;

  const department = $('adm-sub-dept').value.trim().toUpperCase();
  const year = $('adm-sub-year').value.trim();
  const semester = $('adm-sub-semester').value.trim();
  const courseCode = $('adm-sub-code').value.trim().toUpperCase();
  const subjectName = $('adm-sub-name').value.trim();

  const statusBox = $('adm-sub-status');
  const submitBtn = $('adm-sub-submit-btn');
  statusBox.className = 'status-box hidden';

  if (!department || !year || !semester || !courseCode || !subjectName) {
    statusBox.textContent = 'Please fill in all fields.';
    statusBox.className = 'status-box error';
    return;
  }

  submitBtn.disabled = true;
  try {
    const { error } = await supabase.from('subjects').insert({
      department,
      year,
      semester,
      course_code: courseCode,
      subject_name: subjectName,
    });

    if (error) throw new Error(error.message);

    $('admin-subject-form').reset();
    showToast(`Added fixed subject ${courseCode}: ${subjectName}`, 'success');
    invalidateArchiveCaches();
    await Promise.all([loadAllData(), fetchArchiveTaxonomy({ force: true })]);
  } catch (err) {
    statusBox.textContent = err.message || 'Failed to add fixed subject.';
    statusBox.className = 'status-box error';
  } finally {
    submitBtn.disabled = false;
  }
}

function requestDeleteSubject(subjectId) {
  if (!isAdmin()) return;
  const subj = state.subjects.find((s) => s.id === subjectId);
  if (!subj) return;

  openConfirmModal({
    title: 'Delete Fixed Subject',
    message: `Remove "${subj.course_code}: ${subj.subject_name}" from ${subj.department} (${subj.year} • ${subj.semester})?`,
    confirmLabel: 'Delete Subject',
    onConfirm: async () => {
      const { error } = await supabase
        .from('subjects')
        .delete()
        .eq('id', subjectId);

      if (error) {
        showToast(`Failed to delete subject: ${error.message}`, 'error');
        return;
      }
      showToast('Fixed subject removed.', 'success');
      invalidateArchiveCaches();
      await Promise.all([loadAllData(), fetchArchiveTaxonomy({ force: true })]);
    },
  });
}

function renderAllViews() {
  renderDashboard();
  if (state.currentView === 'explorer') renderExplorer();
  if (state.currentView === 'leaderboard') renderLeaderboard();
  if (state.currentView === 'profile') renderProfile();
  if (state.currentView === 'admin') renderAdmin();
}

// ==================== DUAL UPLOAD PIPELINE ====================
function updateUploadSubjectDropdown(preselectSubjectName = null) {
  const selectEl = $('up-subject');
  const department = $('up-department').value.trim();
  const year = $('up-year').value.trim();
  const semester = $('up-semester').value.trim();

  if (!department || !year || !semester) {
    selectEl.innerHTML = '<option value="">Select Department, Year &amp; Semester first</option>';
    selectEl.disabled = true;
    return;
  }

  const matching = getMatchingFixedSubjects(department, year, semester);
  if (matching.length === 0) {
    selectEl.innerHTML = '<option value="">No fixed subjects added for this semester yet</option>';
    selectEl.disabled = true;
    return;
  }

  const sorted = [...matching].sort((a, b) =>
    (a.course_code || '').localeCompare(b.course_code || '')
  );

  selectEl.disabled = false;
  selectEl.innerHTML = [
    '<option value="">Select Subject</option>',
    ...sorted.map((subj) =>
      `<option value="${escapeHtml(subj.id)}">${escapeHtml(subj.course_code)}: ${escapeHtml(subj.subject_name)}</option>`
    ),
  ].join('');

  if (preselectSubjectName) {
    const match = sorted.find(
      (s) => (s.subject_name || '').trim().toLowerCase() === preselectSubjectName.trim().toLowerCase()
    );
    if (match) {
      selectEl.value = match.id;
    }
  }

  updateUploadTopicState();
}

let topicDropdownActiveIndex = -1;

function getExistingTopicsForUploadFolder() {
  const department = $('up-department')?.value.trim() || '';
  const year = $('up-year')?.value.trim() || '';
  const semester = $('up-semester')?.value.trim() || '';
  const selectedSubjectId = $('up-subject')?.value || '';
  const selectedSubject = state.subjects.find((s) => s.id === selectedSubjectId);
  const subject = selectedSubject ? (selectedSubject.subject_name || '').trim() : '';
  const examType = $('up-exam-type')?.value.trim() || '';

  if (!department || !year || !semester || !subject || !examType) {
    return [];
  }

  const deptLower = department.toLowerCase();
  const subjLower = subject.toLowerCase();
  const examLower = examType.toLowerCase();

  const topicsMap = new Map();
  const addTopic = (raw) => {
    const val = String(raw ?? '').trim();
    if (!val) return;
    const key = val.toLowerCase();
    if (!topicsMap.has(key)) {
      topicsMap.set(key, val);
    }
  };

  state.archiveTaxonomy.forEach((row) => {
    if (
      (row.department || '').trim().toLowerCase() === deptLower &&
      (row.year || '').trim() === year &&
      (row.semester || '').trim() === semester &&
      (row.subject || '').trim().toLowerCase() === subjLower &&
      (row.exam_type || '').trim().toLowerCase() === examLower
    ) {
      addTopic(row.topic);
    }
  });

  state.submissions.forEach((sub) => {
    if (
      (sub.department || '').trim().toLowerCase() === deptLower &&
      (sub.year || '').trim() === year &&
      (sub.semester || '').trim() === semester &&
      (sub.subject || '').trim().toLowerCase() === subjLower &&
      (sub.exam_type || '').trim().toLowerCase() === examLower
    ) {
      addTopic(sub.topic);
    }
  });

  return [...topicsMap.values()].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );
}

function isUploadTopicFolderReady() {
  return Boolean(
    $('up-department')?.value.trim() &&
    $('up-year')?.value.trim() &&
    $('up-semester')?.value.trim() &&
    $('up-subject')?.value &&
    $('up-exam-type')?.value.trim()
  );
}

function updateUploadTopicState() {
  const inputEl = $('up-topic');
  const toggleBtn = $('up-topic-toggle-btn');
  if (!inputEl || !toggleBtn) return;

  const ready = isUploadTopicFolderReady();
  inputEl.disabled = !ready;
  toggleBtn.disabled = !ready;
  inputEl.placeholder = ready ? 'Select or type a topic' : 'Select Exam Type first';

  if (!ready) {
    closeTopicDropdown();
    return;
  }

  const dropdownEl = $('up-topic-dropdown');
  if (dropdownEl && !dropdownEl.classList.contains('hidden')) {
    renderTopicDropdown(inputEl.value);
  }
}

function closeTopicDropdown() {
  const dropdownEl = $('up-topic-dropdown');
  const inputEl = $('up-topic');
  if (dropdownEl) dropdownEl.classList.add('hidden');
  if (inputEl) inputEl.setAttribute('aria-expanded', 'false');
  topicDropdownActiveIndex = -1;
}

function renderTopicDropdown(rawFilter = '') {
  const dropdownEl = $('up-topic-dropdown');
  const inputEl = $('up-topic');
  if (!dropdownEl || !inputEl) return;

  if (!isUploadTopicFolderReady()) {
    closeTopicDropdown();
    return;
  }

  const typed = String(rawFilter ?? '').trim();
  const typedLower = typed.toLowerCase();
  const existingTopics = getExistingTopicsForUploadFolder();
  const filtered = typedLower
    ? existingTopics.filter((t) => t.toLowerCase().includes(typedLower))
    : existingTopics;

  const exactMatchExists = typedLower
    ? existingTopics.some((t) => t.toLowerCase() === typedLower)
    : false;

  const itemsHtml = [];

  filtered.forEach((topic) => {
    itemsHtml.push(
      `<button class="topic-option" type="button" role="option" data-topic-value="${escapeHtml(topic)}">${escapeHtml(topic)}</button>`
    );
  });

  if (filtered.length === 0 && !typed) {
    itemsHtml.push('<div class="topic-dropdown-empty">No topics in this folder yet</div>');
  }

  if (typed && !exactMatchExists) {
    itemsHtml.push(
      `<button class="topic-option topic-option-add" type="button" role="option" data-topic-action="add" data-topic-value="${escapeHtml(typed)}">+ Add "${escapeHtml(typed)}" as topic</button>`
    );
  } else if (!typed) {
    itemsHtml.push(
      '<button class="topic-option topic-option-add" type="button" role="option" data-topic-action="focus-new">+ Add new topic...</button>'
    );
  }

  dropdownEl.innerHTML = itemsHtml.join('');
  dropdownEl.classList.remove('hidden');
  inputEl.setAttribute('aria-expanded', 'true');
  topicDropdownActiveIndex = -1;
}

function openTopicDropdown() {
  const inputEl = $('up-topic');
  if (!inputEl || inputEl.disabled) return;
  renderTopicDropdown(inputEl.value);
}

function cleanPdfTitleFromFilename(fileName) {
  return String(fileName || '')
    .replace(/\.pdf$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isPdfFile(file) {
  if (!file) return false;
  return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
}

function getBatchCardEl(uid) {
  return $('batch-items-list')?.querySelector(`.batch-item-card[data-batch-uid="${uid}"]`) || null;
}

function renumberBatchCards() {
  const listEl = $('batch-items-list');
  if (!listEl) return;
  const cards = [...listEl.querySelectorAll('.batch-item-card')];
  const allowRemove = cards.length >= 2;

  cards.forEach((card, idx) => {
    const titleEl = card.querySelector('.batch-card-title');
    if (titleEl) titleEl.textContent = `File #${idx + 1}`;
    const removeBtn = card.querySelector('.batch-remove-btn');
    if (removeBtn) removeBtn.classList.toggle('hidden', !allowRemove);
  });
}

function setBatchCardError(uid, message) {
  const card = getBatchCardEl(uid);
  if (!card) return;
  const errEl = card.querySelector('.batch-card-error');
  if (message) {
    card.classList.add('has-error');
    if (errEl) {
      errEl.textContent = message;
      errEl.classList.remove('hidden');
    }
  } else {
    card.classList.remove('has-error');
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  }
}

function createBatchItem() {
  const uid = `batch-${++state.batchCounter}`;
  const item = { uid, title: '', description: '', file: null };
  state.batchItems.push(item);

  const card = document.createElement('div');
  card.className = 'batch-item-card';
  card.dataset.batchUid = uid;
  card.innerHTML = `
    <div class="batch-card-header">
      <span class="batch-card-title">File #${state.batchItems.length}</span>
      <button class="mini-action-btn danger batch-remove-btn hidden" type="button">Remove</button>
    </div>
    <div class="form-group">
      <label>Title</label>
      <input class="batch-title-input" type="text" placeholder="File title" />
    </div>
    <div class="form-group">
      <label>Description</label>
      <textarea class="batch-desc-input" rows="2" placeholder="Optional"></textarea>
    </div>
    <div class="form-group">
      <label>PDF File (max 15 MB)</label>
      <div class="file-dropzone compact">
        <input class="batch-file-input" type="file" accept=".pdf,application/pdf" />
        <div class="dropzone-content">
          <span class="batch-file-label">Choose PDF or drag and drop</span>
        </div>
      </div>
    </div>
    <div class="batch-card-error hidden" role="alert"></div>
  `;

  const titleInput = card.querySelector('.batch-title-input');
  const descInput = card.querySelector('.batch-desc-input');
  const fileInput = card.querySelector('.batch-file-input');
  const fileLabel = card.querySelector('.batch-file-label');
  const dropzone = card.querySelector('.file-dropzone');
  const removeBtn = card.querySelector('.batch-remove-btn');

  titleInput.addEventListener('input', () => {
    item.title = titleInput.value;
    if (item.title.trim()) setBatchCardError(uid, '');
  });

  descInput.addEventListener('input', () => {
    item.description = descInput.value;
  });

  const handleFilePicked = (file) => {
    item.file = file || null;
    if (!file) {
      fileLabel.textContent = 'Choose PDF or drag and drop';
      return;
    }
    fileLabel.textContent = `${file.name} (${formatBytes(file.size)})`;

    if (!isPdfFile(file)) {
      setBatchCardError(uid, 'Only PDF files (.pdf) are allowed.');
      return;
    }
    if (file.size > MAX_PDF_BYTES) {
      setBatchCardError(uid, `PDF exceeds 15 MB limit (${formatBytes(file.size)}).`);
      return;
    }

    setBatchCardError(uid, '');
    if (!titleInput.value.trim()) {
      const cleaned = cleanPdfTitleFromFilename(file.name);
      titleInput.value = cleaned;
      item.title = cleaned;
    }
  };

  fileInput.addEventListener('change', () => handleFilePicked(fileInput.files?.[0] || null));
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer?.files?.length) {
      fileInput.files = e.dataTransfer.files;
      handleFilePicked(fileInput.files[0]);
    }
  });

  removeBtn.addEventListener('click', () => {
    if (state.isBatchUploading || state.batchItems.length <= 1) return;
    state.batchItems = state.batchItems.filter((x) => x.uid !== uid);
    card.remove();
    renumberBatchCards();
  });

  $('batch-items-list').appendChild(card);
  renumberBatchCards();
  return { item, cardEl: card };
}

function resetBatchUploadUI() {
  state.batchItems = [];
  const listEl = $('batch-items-list');
  if (listEl) listEl.innerHTML = '';
  createBatchItem();
  $('upload-submit-btn').textContent = 'Upload';
}

function setUploadFormLocked(locked) {
  const form = $('upload-form');
  if (!form) return;
  form.querySelectorAll('input, select, textarea, button').forEach((el) => {
    if (el.id === 'up-subject' && !locked) {
      // Keep subject select disabled if there are no fixed subjects for the chosen semester
      const hasOptions = el.options.length > 1;
      el.disabled = !hasOptions;
    } else {
      el.disabled = locked;
    }
  });
}

function openUploadModal() {
  if (!canUpload()) {
    showToast('Uploading requires signing in with a @diu.edu.bd email address.', 'error');
    return;
  }
  const adminMode = isAdmin();
  $('upload-form').reset();
  $('selected-file-label').textContent = 'Choose file or drag and drop';
  $('upload-submit-btn').textContent = 'Upload';
  $('upload-modal-title').textContent = adminMode ? 'Batch Upload' : 'Upload';

  $('single-upload-fields').classList.toggle('hidden', adminMode);
  $('admin-batch-fields').classList.toggle('hidden', !adminMode);
  $('up-title').required = !adminMode;
  $('up-file').required = !adminMode;

  const statusBox = $('upload-status-box');
  statusBox.className = 'status-box hidden';
  statusBox.textContent = '';

  let preselectDept = null;
  let preselectSubject = null;

  // Pre-fill hierarchy fields if user is browsing inside Folder Explorer
  if (state.currentView === 'explorer') {
    if (state.explorerPath.department) preselectDept = state.explorerPath.department;
    if (state.explorerPath.year) $('up-year').value = state.explorerPath.year;
    if (state.explorerPath.semester) $('up-semester').value = state.explorerPath.semester;
    if (state.explorerPath.subject) preselectSubject = state.explorerPath.subject;
    if (state.explorerPath.exam_type) $('up-exam-type').value = state.explorerPath.exam_type;
    if (state.explorerPath.topic) $('up-topic').value = state.explorerPath.topic;
  }

  populateUploadDepartmentDropdown(preselectDept);
  updateUploadSubjectDropdown(preselectSubject);
  updateUploadTopicState();
  closeTopicDropdown();
  if (adminMode) {
    resetBatchUploadUI();
  }
  setUploadFormLocked(false);
  openModal('upload-modal');
}

function setUploadStatus(message, type = 'info') {
  const box = $('upload-status-box');
  box.textContent = message;
  box.className = `status-box ${type}`;
}

async function compressPdfFile(file, onStatus) {
  try {
    if (!window.PDFLib) {
      return file;
    }

    onStatus?.('Optimizing PDF...');
    const arrayBuffer = await file.arrayBuffer();
    const pdfDoc = await window.PDFLib.PDFDocument.load(arrayBuffer, { ignoreEncryption: true });
    const pageCount = pdfDoc.getPageCount();
    if (!pageCount) {
      return file;
    }

    const bytesPerPage = file.size / pageCount;
    let compressedFile;

    if (bytesPerPage <= 300 * 1024) {
      // Path A: Lightweight / Vector PDF -> lossless object stream compression
      const bytes = await pdfDoc.save({ useObjectStreams: true });
      compressedFile = new File([bytes], file.name, { type: 'application/pdf' });
    } else {
      // Path B: Heavy scanned / image-bloated PDF -> re-render at 2.0 scale + JPEG 0.82
      if (!window.pdfjsLib) {
        return file;
      }

      const pdfJsDoc = await window.pdfjsLib.getDocument({ data: arrayBuffer.slice(0) }).promise;
      const rebuiltPdf = await window.PDFLib.PDFDocument.create();

      try {
        for (let i = 1; i <= pdfJsDoc.numPages; i++) {
          onStatus?.(`Optimizing page ${i}/${pdfJsDoc.numPages}...`);
          const page = await pdfJsDoc.getPage(i);
          const originalViewport = page.getViewport({ scale: 1.0 });
          const renderViewport = page.getViewport({ scale: 2.0 });

          const canvas = document.createElement('canvas');
          canvas.width = Math.floor(renderViewport.width);
          canvas.height = Math.floor(renderViewport.height);
          const ctx = canvas.getContext('2d');

          if (ctx) {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;

            const jpgDataUrl = canvas.toDataURL('image/jpeg', 0.82);
            const jpgImage = await rebuiltPdf.embedJpg(jpgDataUrl);
            const newPage = rebuiltPdf.addPage([originalViewport.width, originalViewport.height]);
            newPage.drawImage(jpgImage, {
              x: 0,
              y: 0,
              width: originalViewport.width,
              height: originalViewport.height,
            });
          }

          canvas.width = 0;
          canvas.height = 0;
          page.cleanup?.();
        }
      } finally {
        await pdfJsDoc.destroy?.();
      }

      const bytes = await rebuiltPdf.save({ useObjectStreams: true });
      compressedFile = new File([bytes], file.name, { type: 'application/pdf' });
    }

    // Safety guard: keep compressed version only if at least 10% smaller
    if (compressedFile && compressedFile.size < file.size * 0.90) {
      const savedPct = Math.round(((file.size - compressedFile.size) / file.size) * 100);
      onStatus?.(`Saved ${savedPct}% (${formatBytes(file.size)} -> ${formatBytes(compressedFile.size)})`);
      return compressedFile;
    }

    return file;
  } catch (err) {
    console.warn('[DIU Notes] PDF compression fallback to original file:', err);
    return file;
  }
}

async function uploadSinglePdfSubmission({
  file,
  title,
  description,
  department,
  year,
  semester,
  subject,
  examType,
  topic,
  courseCode,
  accessToken,
  userId,
  onStatus,
}) {
  const readyFile = await compressPdfFile(file, onStatus);
  if (readyFile.size > MAX_PDF_BYTES) {
    throw new Error(`PDF exceeds 15 MB limit (${formatBytes(readyFile.size)}).`);
  }

  if (readyFile.size < file.size) {
    await new Promise((r) => setTimeout(r, 450));
  }

  onStatus?.('Uploading...');
  const workerRes = await fetch(WORKER_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      fileName: readyFile.name,
      fileSize: readyFile.size,
      department,
      year,
      semester,
      subject,
      examType,
      topic,
    }),
  });

  if (!workerRes.ok) {
    let exactError = `Upload rejected (${workerRes.status})`;
    const rawText = await workerRes.text();
    try {
      const parsed = JSON.parse(rawText);
      exactError = parsed.error || parsed.message || rawText || exactError;
    } catch {
      if (rawText) exactError = rawText;
    }
    throw new Error(exactError);
  }

  const { uploadUrl, r2Key } = await workerRes.json();
  if (!uploadUrl || !r2Key) {
    throw new Error('Invalid response from upload gatekeeper.');
  }

  onStatus?.('Uploading...');
  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/pdf',
    },
    body: readyFile,
  });

  if (!putRes.ok) {
    throw new Error(`Storage upload failed (${putRes.status} ${putRes.statusText}).`);
  }

  onStatus?.('Saving...');
  const { error: insertError } = await supabase.from('submissions').insert({
    user_id: userId,
    title,
    course_code: courseCode,
    description: description || null,
    file_type: 'pdf',
    r2_key: r2Key,
    file_size_bytes: readyFile.size,
    department,
    year,
    semester,
    subject,
    exam_type: examType,
    topic,
  });

  if (insertError) {
    throw new Error(insertError.message);
  }
}

async function handleAdminBatchUpload({
  department,
  year,
  semester,
  subject,
  examType,
  topic,
  courseCode,
}) {
  if (state.batchItems.length === 0) {
    setUploadStatus('Add at least one PDF file.', 'error');
    return;
  }

  let firstInvalidCard = null;
  state.batchItems.forEach((item) => {
    setBatchCardError(item.uid, '');
    const title = (item.title || '').trim();
    if (!title) {
      setBatchCardError(item.uid, 'Title is required.');
      if (!firstInvalidCard) firstInvalidCard = getBatchCardEl(item.uid);
      return;
    }
    if (!item.file) {
      setBatchCardError(item.uid, 'Please select a PDF file.');
      if (!firstInvalidCard) firstInvalidCard = getBatchCardEl(item.uid);
      return;
    }
    if (!isPdfFile(item.file)) {
      setBatchCardError(item.uid, 'Only PDF files (.pdf) are allowed.');
      if (!firstInvalidCard) firstInvalidCard = getBatchCardEl(item.uid);
      return;
    }
    if (item.file.size > MAX_PDF_BYTES) {
      setBatchCardError(item.uid, `PDF exceeds 15 MB limit (${formatBytes(item.file.size)}).`);
      if (!firstInvalidCard) firstInvalidCard = getBatchCardEl(item.uid);
    }
  });

  if (firstInvalidCard) {
    setUploadStatus('Fix the highlighted file items before uploading.', 'error');
    firstInvalidCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }

  const submitBtn = $('upload-submit-btn');
  state.isBatchUploading = true;
  setUploadFormLocked(true);

  let uploadedCount = 0;

  try {
    const { data: sessionData, error: sessionErr } = await supabase.auth.getSession();
    if (sessionErr || !sessionData?.session) {
      throw new Error('Your session expired. Please sign in again.');
    }
    const activeSession = sessionData.session;
    const queue = [...state.batchItems];
    const total = queue.length;

    for (let i = 0; i < total; i++) {
      const item = queue[i];
      const cardEl = getBatchCardEl(item.uid);
      submitBtn.textContent = `Uploading ${i + 1} of ${total}...`;
      if (cardEl) cardEl.classList.add('is-uploading');

      try {
        await uploadSinglePdfSubmission({
          file: item.file,
          title: item.title.trim(),
          description: (item.description || '').trim(),
          department,
          year,
          semester,
          subject,
          examType,
          topic,
          courseCode,
          accessToken: activeSession.access_token,
          userId: activeSession.user.id,
          onStatus: (msg) => setUploadStatus(`[${i + 1}/${total}] ${msg}`, 'info'),
        });

        uploadedCount += 1;
        state.batchItems = state.batchItems.filter((x) => x.uid !== item.uid);
        if (cardEl) cardEl.remove();
        renumberBatchCards();
      } catch (itemErr) {
        if (cardEl) cardEl.classList.remove('is-uploading');
        setBatchCardError(item.uid, itemErr.message || 'Upload failed.');
        setUploadStatus(
          `Uploaded ${uploadedCount} of ${total}. Failed on "${item.title.trim()}": ${itemErr.message}`,
          'error'
        );
        if (uploadedCount > 0) {
          invalidateArchiveCaches({ clearAllTopics: true });
          await Promise.all([loadAllData(), fetchArchiveTaxonomy({ force: true })]);
        }
        return;
      }
    }

    state.isBatchUploading = false;
    resetBatchUploadUI();
    closeModal('upload-modal');
    showToast(`Uploaded ${total} ${total === 1 ? 'PDF' : 'PDFs'}.`, 'success');
    invalidateArchiveCaches({
      affectedPaths: [{ department, year, semester, subject, exam_type: examType, topic }],
      clearAllTopics: true,
    });
    await Promise.all([loadAllData(), fetchArchiveTaxonomy({ force: true })]);
  } catch (err) {
    setUploadStatus(err.message || 'Batch upload failed.', 'error');
  } finally {
    state.isBatchUploading = false;
    setUploadFormLocked(false);
    submitBtn.textContent = 'Upload';
  }
}

async function handleUploadSubmit(event) {
  event.preventDefault();
  if (!canUpload()) {
    setUploadStatus('Only @diu.edu.bd accounts or admins can upload resources.', 'error');
    return;
  }

  const department = $('up-department').value.trim();
  const year = $('up-year').value.trim();
  const semester = $('up-semester').value.trim();
  const selectedSubjectId = $('up-subject').value;
  const selectedSubject = state.subjects.find((s) => s.id === selectedSubjectId);
  if (!department || !year || !semester || !selectedSubject) {
    setUploadStatus('Please select Department, Year, Semester, and Subject.', 'error');
    return;
  }
  const subject = selectedSubject.subject_name.trim();
  const examType = $('up-exam-type').value.trim();
  const topic = $('up-topic').value.trim();
  const courseCode = (selectedSubject.course_code || '').trim();

  if (!examType || !topic) {
    setUploadStatus('Please select Exam Type and enter a Topic.', 'error');
    return;
  }

  if (isAdmin()) {
    await handleAdminBatchUpload({
      department,
      year,
      semester,
      subject,
      examType,
      topic,
      courseCode,
    });
    return;
  }

  const title = $('up-title').value.trim();
  const description = $('up-description').value.trim();
  const file = $('up-file').files?.[0];

  if (!file) {
    setUploadStatus('Please select a file (.pdf, .c, .cpp, .py, or .sql).', 'error');
    return;
  }

  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    setUploadStatus('Unsupported file format. Accepted: .pdf, .c, .cpp, .py, .sql.', 'error');
    return;
  }

  const submitBtn = $('upload-submit-btn');
  submitBtn.disabled = true;

  try {
    const { data: sessionData, error: sessionErr } = await supabase.auth.getSession();
    if (sessionErr || !sessionData?.session) {
      throw new Error('Your session expired. Please sign in again.');
    }
    const activeSession = sessionData.session;

    if (CODE_EXTENSIONS.includes(ext)) {
      // Path 1: Code files (.c, .cpp, .py, .sql) -> Supabase DB
      if (file.size > MAX_CODE_BYTES) {
        throw new Error(`Code file exceeds the 200 KB limit (${formatBytes(file.size)}).`);
      }

      setUploadStatus('Reading code file...', 'info');
      const codeContent = await file.text();
      if (new Blob([codeContent]).size > MAX_CODE_BYTES) {
        throw new Error('Code content exceeds the 200 KB limit.');
      }

      setUploadStatus('Saving code submission to database...', 'info');
      const { error: insertError } = await supabase.from('submissions').insert({
        user_id: activeSession.user.id,
        title,
        course_code: courseCode,
        description: description || null,
        file_type: ext,
        file_size_bytes: file.size,
        code_content: codeContent,
        department,
        year,
        semester,
        subject,
        exam_type: examType,
        topic,
      });

      if (insertError) {
        throw new Error(insertError.message);
      }
    } else {
      // Path 2: PDF files (.pdf) -> Client-side compression -> Gatekeeper Worker -> Cloudflare R2 -> Supabase DB
      await uploadSinglePdfSubmission({
        file,
        title,
        description,
        department,
        year,
        semester,
        subject,
        examType,
        topic,
        courseCode,
        accessToken: activeSession.access_token,
        userId: activeSession.user.id,
        onStatus: (msg) => setUploadStatus(msg, 'info'),
      });
    }

    closeModal('upload-modal');
    showToast('Resource uploaded successfully!', 'success');
    invalidateArchiveCaches({
      affectedPaths: [{ department, year, semester, subject, exam_type: examType, topic }],
    });
    await Promise.all([loadAllData(), fetchArchiveTaxonomy({ force: true })]);
  } catch (err) {
    setUploadStatus(err.message || 'Upload failed.', 'error');
  } finally {
    submitBtn.disabled = false;
  }
}

// ==================== EDIT & DELETE SUBMISSIONS ====================
function openEditModal(submissionId) {
  const sub = state.submissions.find((s) => s.id === submissionId);
  if (!sub) return;

  $('edit-id').value = sub.id;
  $('edit-department').value = sub.department || '';
  $('edit-year').value = sub.year || '1st Year';
  $('edit-semester').value = sub.semester || '1st Semester';
  $('edit-subject').value = sub.subject || '';
  $('edit-exam-type').value = sub.exam_type || 'Midterm';
  $('edit-topic').value = sub.topic || '';
  $('edit-course-code').value = sub.course_code || '';
  $('edit-title').value = sub.title || '';
  $('edit-description').value = sub.description || '';

  const statusBox = $('edit-status-box');
  statusBox.className = 'status-box hidden';
  statusBox.textContent = '';

  openModal('edit-modal');
}

async function handleEditSubmit(event) {
  event.preventDefault();
  const submissionId = $('edit-id').value;
  const submitBtn = $('edit-submit-btn');
  const statusBox = $('edit-status-box');

  submitBtn.disabled = true;
  try {
    const payload = {
      department: $('edit-department').value.trim(),
      year: $('edit-year').value.trim(),
      semester: $('edit-semester').value.trim(),
      subject: $('edit-subject').value.trim(),
      exam_type: $('edit-exam-type').value.trim(),
      topic: $('edit-topic').value.trim(),
      course_code: $('edit-course-code').value.trim(),
      title: $('edit-title').value.trim(),
      description: $('edit-description').value.trim() || null,
    };

    const existingSub = state.submissions.find((s) => s.id === submissionId) ||
      state.pinnedSubmissions.find((s) => s.id === submissionId);

    const { error } = await supabase
      .from('submissions')
      .update(payload)
      .eq('id', submissionId);

    if (error) throw new Error(error.message);

    closeModal('edit-modal');
    showToast('Submission updated.', 'success');
    const affectedPaths = [payload];
    if (existingSub) affectedPaths.push(existingSub);
    invalidateArchiveCaches({ affectedPaths });
    await Promise.all([loadAllData(), fetchArchiveTaxonomy({ force: true })]);
  } catch (err) {
    statusBox.textContent = err.message || 'Failed to update submission.';
    statusBox.className = 'status-box error';
  } finally {
    submitBtn.disabled = false;
  }
}

function requestDeleteSubmission(submissionId) {
  const sub = state.submissions.find((s) => s.id === submissionId) ||
              state.pinnedSubmissions.find((s) => s.id === submissionId);
  if (!sub) return;

  openConfirmModal({
    title: 'Delete Submission',
    message: `Are you sure you want to delete "${sub.title}"? This action cannot be undone.`,
    confirmLabel: 'Delete',
    onConfirm: async () => {
      try {
        if (sub.file_type === 'pdf' && sub.r2_key && String(sub.r2_key).trim() !== '') {
          const { data: sessionData, error: sessionErr } = await supabase.auth.getSession();
          if (sessionErr || !sessionData?.session?.access_token) {
            throw new Error('Your session expired. Please sign in again.');
          }

          const workerRes = await fetch(WORKER_URL, {
            method: 'DELETE',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${sessionData.session.access_token}`,
            },
            body: JSON.stringify({
              submissionId: sub.id,
              r2Key: sub.r2_key,
            }),
          });

          if (!workerRes.ok) {
            let exactError = `Storage deletion failed (${workerRes.status})`;
            const rawText = await workerRes.text();
            try {
              const parsed = JSON.parse(rawText);
              exactError = parsed.error || parsed.message || rawText || exactError;
            } catch {
              if (rawText) exactError = rawText;
            }
            throw new Error(exactError);
          }
        }

        const { error } = await supabase
          .from('submissions')
          .delete()
          .eq('id', sub.id);

        if (error) {
          throw new Error(error.message);
        }

        state.userPinnedNotes.delete(sub.id);
        state.codeContentCache.delete(sub.id);
        showToast('Submission deleted.', 'success');
        invalidateArchiveCaches({ affectedPaths: [sub] });
        await Promise.all([loadAllData(), fetchArchiveTaxonomy({ force: true })]);
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, 'error');
      }
    },
  });
}

async function togglePinSubmission(submissionId) {
  if (!isAdmin()) return;
  const sub = state.submissions.find((s) => s.id === submissionId);
  if (!sub) return;

  const nextPinned = !sub.is_pinned;
  const { error } = await supabase
    .from('submissions')
    .update({ is_pinned: nextPinned })
    .eq('id', submissionId);

  if (error) {
    showToast(`Failed to update pin status: ${error.message}`, 'error');
    return;
  }

  showToast(nextPinned ? 'Pinned to Dashboard.' : 'Unpinned from Dashboard.', 'success');
  await loadAllData();
}

async function toggleUserPin(submissionId) {
  if (!state.user) {
    showToast('Sign in to pin notes.', 'info');
    return;
  }
  if (state.pinningIds.has(submissionId)) return;
  state.pinningIds.add(submissionId);

  const currentlyPinned = state.userPinnedNotes.has(submissionId);
  try {
    if (currentlyPinned) {
      const { error } = await supabase
        .from('pinned_notes')
        .delete()
        .eq('user_id', state.user.id)
        .eq('submission_id', submissionId);
      if (error) throw error;
      state.userPinnedNotes.delete(submissionId);
      showToast('Unpinned from My Pinned.', 'info');
    } else {
      const { error } = await supabase
        .from('pinned_notes')
        .insert({ user_id: state.user.id, submission_id: submissionId });
      if (error) throw error;
      state.userPinnedNotes.add(submissionId);
      showToast('Pinned to Dashboard.', 'success');
    }

    renderAllViews();
    if (state.activeViewerSubmission?.id === submissionId) {
      updateViewerPinUI(state.activeViewerSubmission);
    }
  } catch (err) {
    showToast(`Pin failed: ${err.message}`, 'error');
  } finally {
    state.pinningIds.delete(submissionId);
  }
}

function updateViewerPinUI(sub) {
  const btn = $('viewer-pin-btn');
  if (!btn || !sub) return;
  const isPinned = state.userPinnedNotes.has(sub.id);
  btn.classList.toggle('active', isPinned);
  btn.setAttribute('aria-pressed', String(isPinned));
  const label = btn.querySelector('span');
  if (label) label.textContent = isPinned ? 'Unpin' : 'Pin';
  $('viewer-pinned-badge').classList.toggle('hidden', !isPinned);
}

// ==================== UPVOTES ====================
async function toggleUpvote(submissionId) {
  if (!state.user) {
    showToast('Sign in with Google to upvote submissions.', 'info');
    return;
  }

  const sub = state.submissions.find((s) => s.id === submissionId) ||
              state.pinnedSubmissions.find((s) => s.id === submissionId);
  if (!sub) return;

  if (sub.user_id === state.user.id) {
    showToast('You cannot upvote your own submission.', 'info');
    return;
  }

  if (state.upvotingIds.has(submissionId)) return;
  state.upvotingIds.add(submissionId);

  const currentlyUpvoted = state.userUpvotes.has(submissionId);
  const delta = currentlyUpvoted ? -1 : 1;

  try {
    if (currentlyUpvoted) {
      const { error } = await supabase
        .from('upvotes')
        .delete()
        .eq('user_id', state.user.id)
        .eq('submission_id', submissionId);
      if (error) throw error;
      state.userUpvotes.delete(submissionId);
    } else {
      const { error } = await supabase
        .from('upvotes')
        .insert({ user_id: state.user.id, submission_id: submissionId });
      if (error) throw error;
      state.userUpvotes.add(submissionId);
    }

    // Update local state live across both lists
    [state.submissions, state.pinnedSubmissions].forEach((list) => {
      const target = list.find((item) => item.id === submissionId);
      if (target) {
        target.upvotes_count = Math.max(0, Number(target.upvotes_count || 0) + delta);
      }
    });

    renderAllViews();

    if (state.activeViewerSubmission?.id === submissionId) {
      updateViewerUpvoteUI(state.activeViewerSubmission);
    }
  } catch (err) {
    showToast(`Upvote failed: ${err.message}`, 'error');
  } finally {
    state.upvotingIds.delete(submissionId);
  }
}

function updateViewerUpvoteUI(sub) {
  const btn = $('viewer-upvote-btn');
  const isUpvoted = state.userUpvotes.has(sub.id);
  const isOwner = state.user && sub.user_id === state.user.id;
  btn.classList.toggle('upvoted', isUpvoted);
  btn.disabled = Boolean(isOwner);
  btn.title = isOwner ? 'You cannot upvote your own submission' : 'Toggle upvote';
  $('viewer-upvote-count').textContent = String(Number(sub.upvotes_count || 0));
}

// ==================== FILE / CODE VIEWER (INLINE, NO DOWNLOAD) ====================
function setViewerExpanded(expanded) {
  state.viewerExpanded = Boolean(expanded);
  document.body.classList.toggle('viewer-expanded', state.viewerExpanded);
  const btn = $('viewer-expand-btn');
  if (btn) {
    btn.setAttribute('aria-pressed', String(state.viewerExpanded));
    const label = btn.querySelector('span');
    if (label) label.textContent = state.viewerExpanded ? 'Collapse' : 'Expand for better view';
  }
}

function cleanupPdfViewer() {
  setViewerExpanded(false);
  state.pdfRenderToken += 1;
  if (state.activePdfDoc) {
    try {
      state.activePdfDoc.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
    state.activePdfDoc = null;
  }
  const stage = $('viewer-pdf-pages');
  if (stage) stage.innerHTML = '';
  const fallback = $('viewer-pdf-fallback');
  if (fallback) {
    fallback.src = 'about:blank';
    fallback.classList.add('hidden');
  }
  state.activeViewerSubmission = null;
}

async function renderPdfPages(pdfDoc, zoom, token) {
  const stage = $('viewer-pdf-pages');
  stage.innerHTML = '';
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  for (let i = 1; i <= pdfDoc.numPages; i++) {
    if (token !== state.pdfRenderToken) return;
    const page = await pdfDoc.getPage(i);
    if (token !== state.pdfRenderToken) return;

    const cssViewport = page.getViewport({ scale: zoom });
    const renderViewport = page.getViewport({ scale: zoom * dpr });

    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-page-canvas';
    canvas.width = Math.floor(renderViewport.width);
    canvas.height = Math.floor(renderViewport.height);
    canvas.style.width = `${Math.floor(cssViewport.width)}px`;

    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;
    }

    if (token !== state.pdfRenderToken) return;
    stage.appendChild(canvas);
    page.cleanup?.();
  }
}

async function loadProtectedPdf(pdfUrl) {
  const token = ++state.pdfRenderToken;
  const controls = $('viewer-pdf-controls');
  const stage = $('viewer-pdf-pages');
  const fallback = $('viewer-pdf-fallback');

  controls.classList.remove('hidden');
  stage.classList.remove('hidden');
  fallback.classList.add('hidden');
  $('viewer-pdf-page-count').textContent = 'Loading...';
  stage.innerHTML = '';

  try {
    if (!window.pdfjsLib) {
      throw new Error('pdf.js unavailable');
    }
    const pdfDoc = await window.pdfjsLib.getDocument({ url: pdfUrl }).promise;
    if (token !== state.pdfRenderToken) {
      await pdfDoc.destroy?.();
      return;
    }
    state.activePdfDoc = pdfDoc;
    $('viewer-pdf-page-count').textContent = `${pdfDoc.numPages} ${pdfDoc.numPages === 1 ? 'page' : 'pages'}`;
    await renderPdfPages(pdfDoc, state.pdfZoom, token);
  } catch (err) {
    if (token !== state.pdfRenderToken) return;
    console.warn('[DIU Notes] Canvas PDF render fallback:', err?.message || err);
    controls.classList.add('hidden');
    stage.classList.add('hidden');
    fallback.classList.remove('hidden');
    fallback.src = `${pdfUrl}#toolbar=0&navpanes=0&scrollbar=1`;
  }
}

function closeViewerView() {
  switchView(state.previousView || 'dashboard');
}

function findSubmissionById(submissionId) {
  let sub = state.submissions.find((s) => s.id === submissionId) ||
            state.pinnedSubmissions.find((s) => s.id === submissionId);
  if (sub) return sub;

  for (const rows of state.topicFilesMap.values()) {
    const match = rows.find((s) => s.id === submissionId);
    if (match) return match;
  }
  return null;
}

async function fetchSubmissionCodeContent(submissionId) {
  if (state.codeContentCache.has(submissionId)) {
    return state.codeContentCache.get(submissionId);
  }

  const { data, error } = await supabase
    .from('submissions')
    .select('id, code_content')
    .eq('id', submissionId)
    .single();

  if (error) {
    throw new Error(error.message);
  }

  const code = data?.code_content ?? '';
  state.codeContentCache.set(submissionId, code);
  return code;
}

function renderCodeInViewer(codeText, fileType) {
  const codeEl = $('viewer-code-block');
  codeEl.removeAttribute('data-highlighted');
  codeEl.className = `language-${getHljsLanguage(fileType)}`;
  codeEl.textContent = codeText;

  if (window.hljs) {
    window.hljs.highlightElement(codeEl);
  }

  const lineCount = Math.max(1, codeText.split('\n').length);
  const lineNumbers = Array.from({ length: lineCount }, (_, i) => i + 1).join('\n');
  $('viewer-line-numbers').textContent = lineNumbers;
}

function openViewerView(submissionId) {
  const sub = findSubmissionById(submissionId);
  if (!sub) return;

  if (state.currentView !== 'viewer') {
    state.previousView = state.currentView || 'dashboard';
  }

  cleanupPdfViewer();
  state.activeViewerSubmission = sub;
  state.pdfZoom = 2.0;
  $('pdf-zoom-label').textContent = '200%';

  const typeBadge = $('viewer-type-badge');
  typeBadge.textContent = getFileLabel(sub.file_type);
  typeBadge.className = 'mono-pill';

  $('viewer-course-badge').textContent = sub.course_code || 'DIU';
  $('viewer-exam-badge').textContent = sub.exam_type || 'Exam';
  $('viewer-pinned-badge').classList.toggle('hidden', !state.userPinnedNotes.has(sub.id));

  $('viewer-title').textContent = sub.title;
  $('viewer-hierarchy').textContent = [
    sub.department,
    sub.year,
    sub.semester,
    sub.subject,
    sub.exam_type,
    sub.topic,
  ].filter(Boolean).join(' / ');

  $('viewer-author-name').textContent = getAuthorName(sub);
  $('viewer-date').textContent = formatDate(sub.created_at);
  $('viewer-size').textContent = formatBytes(sub.file_size_bytes);

  const descEl = $('viewer-description');
  if (sub.description) {
    descEl.textContent = sub.description;
    descEl.classList.remove('hidden');
  } else {
    descEl.classList.add('hidden');
  }

  updateViewerUpvoteUI(sub);
  updateViewerPinUI(sub);

  const isPdf = sub.file_type === 'pdf';
  $('viewer-pdf-container').classList.toggle('hidden', !isPdf);
  $('viewer-code-container').classList.toggle('hidden', isPdf);
  $('viewer-copy-btn').classList.toggle('hidden', isPdf);

  switchView('viewer');
  window.scrollTo(0, 0);

  if (isPdf) {
    loadProtectedPdf(buildR2Url(sub.r2_key));
  } else {
    $('viewer-copy-btn').querySelector('span').textContent = 'Copy';
    const token = ++state.codeFetchToken;

    if (state.codeContentCache.has(sub.id)) {
      renderCodeInViewer(state.codeContentCache.get(sub.id), sub.file_type);
    } else if (typeof sub.code_content === 'string') {
      state.codeContentCache.set(sub.id, sub.code_content);
      renderCodeInViewer(sub.code_content, sub.file_type);
    } else {
      const codeEl = $('viewer-code-block');
      codeEl.removeAttribute('data-highlighted');
      codeEl.className = '';
      codeEl.textContent = 'Loading code...';
      $('viewer-line-numbers').textContent = '1';

      fetchSubmissionCodeContent(sub.id)
        .then((codeText) => {
          if (token !== state.codeFetchToken || state.activeViewerSubmission?.id !== sub.id) return;
          renderCodeInViewer(codeText, sub.file_type);
        })
        .catch((err) => {
          if (token !== state.codeFetchToken || state.activeViewerSubmission?.id !== sub.id) return;
          codeEl.textContent = `// Failed to load code content: ${err.message}`;
          showToast(`Failed to load code: ${err.message}`, 'error');
        });
    }
  }
}

async function copyViewerCode() {
  const sub = state.activeViewerSubmission;
  if (!sub || sub.file_type === 'pdf') return;

  let text = state.codeContentCache.get(sub.id);
  if (typeof text !== 'string') {
    if (typeof sub.code_content === 'string') {
      text = sub.code_content;
    } else {
      try {
        text = await fetchSubmissionCodeContent(sub.id);
      } catch (err) {
        showToast(`Failed to copy code: ${err.message}`, 'error');
        return;
      }
    }
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    }

    const labelSpan = $('viewer-copy-btn').querySelector('span');
    labelSpan.textContent = 'Copied';
    setTimeout(() => {
      labelSpan.textContent = 'Copy';
    }, 2000);
  } catch {
    showToast('Could not copy to clipboard.', 'error');
  }
}

// ==================== EVENT WIRING ====================
function setupEventListeners() {
  // Avatar fallback handler without inline scripts
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (img && img.tagName === 'IMG' && img.dataset.avatarName && !img.dataset.fallbackApplied) {
      img.dataset.fallbackApplied = '1';
      img.src = makeInitialsAvatar(img.dataset.avatarName);
    }
  }, true);

  // Theme toggle
  $('theme-toggle-btn').addEventListener('click', toggleTheme);

  // Mobile drawer
  $('mobile-menu-btn').addEventListener('click', openMobileDrawer);
  $('close-drawer-btn').addEventListener('click', closeMobileDrawer);
  $('drawer-backdrop').addEventListener('click', closeMobileDrawer);

  // Navigation buttons
  document.addEventListener('click', (e) => {
    const navTrigger = e.target.closest('[data-nav]');
    if (navTrigger) {
      e.preventDefault();
      switchView(navTrigger.dataset.nav);
      return;
    }

    // Modal close buttons / backdrops
    const closeTrigger = e.target.closest('[data-close-modal]');
    if (closeTrigger) {
      closeModal(closeTrigger.dataset.closeModal);
      return;
    }

    // Explorer breadcrumb clicks
    const crumbBtn = e.target.closest('[data-crumb-depth]');
    if (crumbBtn) {
      const targetDepth = Number(crumbBtn.dataset.crumbDepth);
      if (targetDepth < 0) {
        resetExplorer();
      } else {
        setExplorerLevel(targetDepth, state.explorerPath[HIERARCHY_LEVELS[targetDepth].key]);
      }
      return;
    }

    // Explorer folder card clicks
    const folderBtn = e.target.closest('[data-folder-depth]');
    if (folderBtn) {
      const depth = Number(folderBtn.dataset.folderDepth);
      const name = folderBtn.dataset.folderName;
      setExplorerLevel(depth, name);
      return;
    }

    // Submission card / table actions
    const actionEl = e.target.closest('[data-action]');
    if (actionEl) {
      const action = actionEl.dataset.action;
      const id = actionEl.dataset.id;
      if (action === 'open') openViewerView(id);
      else if (action === 'upvote') toggleUpvote(id);
      else if (action === 'user-pin') toggleUserPin(id);
      else if (action === 'pin') togglePinSubmission(id);
      else if (action === 'delete') requestDeleteSubmission(id);
      else if (action === 'edit') openEditModal(id);
      else if (action === 'delete-subject') requestDeleteSubject(id);
    }
  });

  // Keyboard shortcuts (Ctrl+K / Cmd+K search, block Ctrl+S/P in viewer, Escape modals/viewer)
  document.addEventListener('keydown', (e) => {
    if (state.currentView === 'viewer' && (e.ctrlKey || e.metaKey)) {
      const k = e.key.toLowerCase();
      if (k === 's' || k === 'p') {
        e.preventDefault();
        return;
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      switchView('dashboard');
      $('global-search-input').focus();
      return;
    }
    if (e.key === 'Escape') {
      const openModals = document.querySelectorAll('.modal:not(.hidden)');
      if (openModals.length) {
        closeModal(openModals[openModals.length - 1].id);
        return;
      }
      if (state.currentView === 'viewer') {
        if (state.viewerExpanded) {
          setViewerExpanded(false);
        } else {
          closeViewerView();
        }
      }
      closeMobileDrawer();
      $('user-dropdown').classList.add('hidden');
    }
  });

  // Topbar search trigger
  $('global-search-trigger').addEventListener('click', () => {
    switchView('dashboard');
    $('global-search-input').focus();
  });

  // View mode toggle (Grid / List)
  $('view-mode-grid').addEventListener('click', () => {
    state.dashboardViewMode = 'grid';
    renderDashboard();
  });
  $('view-mode-list').addEventListener('click', () => {
    state.dashboardViewMode = 'list';
    renderDashboard();
  });

  // User dropdown toggle
  $('user-pill-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('user-dropdown');
    const willOpen = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !willOpen);
    $('user-pill-btn').setAttribute('aria-expanded', String(willOpen));
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#user-menu-wrapper')) {
      $('user-dropdown').classList.add('hidden');
      $('user-pill-btn').setAttribute('aria-expanded', 'false');
    }
  });

  // Auth buttons
  $('auth-signin-btn').addEventListener('click', signInWithGoogle);
  $('drawer-signin-btn').addEventListener('click', signInWithGoogle);
  $('auth-signout-btn').addEventListener('click', signOut);
  $('drawer-signout-btn').addEventListener('click', signOut);

  // Domain banner dismiss
  $('dismiss-banner-btn').addEventListener('click', () => {
    state.bannerDismissed = true;
    $('domain-banner').classList.add('hidden');
  });

  // Upload triggers
  $('open-upload-btn').addEventListener('click', openUploadModal);
  $('drawer-upload-btn').addEventListener('click', () => {
    closeMobileDrawer();
    openUploadModal();
  });
  $('profile-upload-btn').addEventListener('click', openUploadModal);

  // Search & Dashboard Filter Pills
  let searchTimer = null;
  $('global-search-input').addEventListener('input', (e) => {
    const val = e.target.value;
    $('clear-search-btn').classList.toggle('hidden', !val);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.searchQuery = val;
      renderDashboard();
    }, 150);
  });

  $('clear-search-btn').addEventListener('click', () => {
    $('global-search-input').value = '';
    $('clear-search-btn').classList.add('hidden');
    state.searchQuery = '';
    renderDashboard();
  });

  $('file-type-pills').addEventListener('click', (e) => {
    const pill = e.target.closest('.pill[data-type]');
    if (!pill) return;
    state.fileTypeFilter = pill.dataset.type;
    $('file-type-pills').querySelectorAll('.pill').forEach((p) => {
      p.classList.toggle('active', p === pill);
    });
    renderDashboard();
  });

  // Explorer controls
  $('explorer-back-btn').addEventListener('click', () => {
    const depth = getExplorerDepth();
    if (depth > 0) {
      state.explorerPath[HIERARCHY_LEVELS[depth - 1].key] = null;
      state.lastRevalidatedTopicKey = '';
      renderExplorer();
    }
  });

  $('explorer-reset-btn').addEventListener('click', resetExplorer);

  $('explorer-refresh-btn')?.addEventListener('click', async () => {
    state.prefetchedSubjects.clear();
    state.lastRevalidatedTopicKey = '';
    const tasks = [fetchArchiveTaxonomy({ force: true })];
    if (getExplorerDepth() === HIERARCHY_LEVELS.length) {
      tasks.push(fetchTopicFiles(state.explorerPath, { force: true }));
    }
    await Promise.all(tasks);
  });

  $('explorer-type-pills').addEventListener('click', (e) => {
    const pill = e.target.closest('.pill[data-type]');
    if (!pill) return;
    state.explorerTypeFilter = pill.dataset.type;
    renderExplorer();
  });

  // Leaderboard controls (Monthly / All Time toggle, Refresh, Back to Notes)
  $('leaderboard-scope-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-lb-scope]');
    if (!btn) return;
    const scope = btn.dataset.lbScope;
    if (scope !== state.leaderboardScope) {
      state.leaderboardScope = scope;
      renderLeaderboard();
    }
  });

  $('leaderboard-refresh-btn').addEventListener('click', () => {
    fetchLeaderboardData(true);
  });

  $('leaderboard-back-btn').addEventListener('click', () => {
    const target = state.previousView && state.previousView !== 'leaderboard' ? state.previousView : 'dashboard';
    switchView(target);
  });

  // Admin sub-tabs
  document.querySelectorAll('[data-admin-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.adminTab = btn.dataset.adminTab;
      renderAdmin();
    });
  });

  // File Dropzone UI
  const dropzone = $('file-dropzone');
  const fileInput = $('up-file');

  const updateSelectedFileLabel = (file) => {
    if (!file) {
      $('selected-file-label').textContent = 'Choose file or drag and drop';
      return;
    }
    $('selected-file-label').textContent = `${file.name} (${formatBytes(file.size)})`;
  };

  fileInput.addEventListener('change', () => updateSelectedFileLabel(fileInput.files?.[0]));
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer?.files?.length) {
      fileInput.files = e.dataTransfer.files;
      updateSelectedFileLabel(fileInput.files[0]);
    }
  });

  // Cascading Upload Subject & Topic dropdowns
  const refreshSubjectSelect = () => updateUploadSubjectDropdown();
  $('up-department').addEventListener('change', refreshSubjectSelect);
  $('up-year').addEventListener('change', refreshSubjectSelect);
  $('up-semester').addEventListener('change', refreshSubjectSelect);
  $('up-subject').addEventListener('change', updateUploadTopicState);
  $('up-exam-type').addEventListener('change', updateUploadTopicState);

  const upTopicInput = $('up-topic');
  const upTopicToggleBtn = $('up-topic-toggle-btn');
  const upTopicDropdown = $('up-topic-dropdown');
  const upTopicCombobox = $('up-topic-combobox');

  upTopicInput.addEventListener('focus', () => openTopicDropdown());
  upTopicInput.addEventListener('click', () => openTopicDropdown());
  upTopicInput.addEventListener('input', () => renderTopicDropdown(upTopicInput.value));

  upTopicToggleBtn.addEventListener('click', () => {
    if (upTopicInput.disabled) return;
    if (upTopicDropdown.classList.contains('hidden')) {
      upTopicInput.focus();
      openTopicDropdown();
    } else {
      closeTopicDropdown();
    }
  });

  upTopicDropdown.addEventListener('mousedown', (e) => {
    // Prevent input blur before click registers
    e.preventDefault();
  });

  upTopicDropdown.addEventListener('click', (e) => {
    const option = e.target.closest('.topic-option');
    if (!option) return;

    if (option.dataset.topicAction === 'focus-new') {
      upTopicInput.value = '';
      upTopicInput.focus();
      renderTopicDropdown('');
      return;
    }

    const chosen = option.dataset.topicValue || '';
    if (chosen) {
      upTopicInput.value = chosen;
    }
    closeTopicDropdown();
  });

  upTopicInput.addEventListener('keydown', (e) => {
    const isHidden = upTopicDropdown.classList.contains('hidden');
    if (e.key === 'Escape') {
      closeTopicDropdown();
      return;
    }
    if (isHidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      openTopicDropdown();
      return;
    }
    if (isHidden) return;

    const options = [...upTopicDropdown.querySelectorAll('.topic-option')];
    if (options.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      topicDropdownActiveIndex = (topicDropdownActiveIndex + 1) % options.length;
      options.forEach((opt, idx) => opt.classList.toggle('active', idx === topicDropdownActiveIndex));
      options[topicDropdownActiveIndex].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      topicDropdownActiveIndex = (topicDropdownActiveIndex - 1 + options.length) % options.length;
      options.forEach((opt, idx) => opt.classList.toggle('active', idx === topicDropdownActiveIndex));
      options[topicDropdownActiveIndex].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && topicDropdownActiveIndex >= 0) {
      e.preventDefault();
      options[topicDropdownActiveIndex].click();
    }
  });

  document.addEventListener('click', (e) => {
    if (upTopicCombobox && !upTopicCombobox.contains(e.target)) {
      closeTopicDropdown();
    }
  });

  // Forms
  $('upload-form').addEventListener('submit', handleUploadSubmit);
  $('batch-add-more-btn').addEventListener('click', () => {
    if (state.isBatchUploading) return;
    const { cardEl } = createBatchItem();
    cardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    cardEl.querySelector('.batch-title-input')?.focus();
  });
  $('edit-form').addEventListener('submit', handleEditSubmit);
  $('admin-subject-form').addEventListener('submit', handleAdminSubjectSubmit);

  // Viewer actions & download protection
  $('viewer-back-btn').addEventListener('click', closeViewerView);
  $('viewer-pin-btn').addEventListener('click', () => {
    if (state.activeViewerSubmission) {
      toggleUserPin(state.activeViewerSubmission.id);
    }
  });
  $('viewer-expand-btn').addEventListener('click', () => {
    setViewerExpanded(!state.viewerExpanded);
  });
  $('viewer-upvote-btn').addEventListener('click', () => {
    if (state.activeViewerSubmission) {
      toggleUpvote(state.activeViewerSubmission.id);
    }
  });
  $('viewer-copy-btn').addEventListener('click', copyViewerCode);

  const changePdfZoom = async (delta) => {
    if (!state.activePdfDoc) return;
    const nextZoom = Math.min(3.0, Math.max(0.5, Number((state.pdfZoom + delta).toFixed(2))));
    if (nextZoom === state.pdfZoom) return;
    state.pdfZoom = nextZoom;
    $('pdf-zoom-label').textContent = `${Math.round(nextZoom * 100)}%`;
    const token = ++state.pdfRenderToken;
    await renderPdfPages(state.activePdfDoc, nextZoom, token);
  };
  $('pdf-zoom-in').addEventListener('click', () => changePdfZoom(0.25));
  $('pdf-zoom-out').addEventListener('click', () => changePdfZoom(-0.25));

  $('viewer-pdf-container').addEventListener('contextmenu', (e) => e.preventDefault());
  $('viewer-pdf-container').addEventListener('dragstart', (e) => e.preventDefault());

  // Confirm modal
  $('confirm-accept-btn').addEventListener('click', async () => {
    const action = state.confirmAction;
    state.confirmAction = null;
    closeModal('confirm-modal');
    if (typeof action === 'function') {
      await action();
    }
  });
}

// ==================== INITIALIZATION ====================
function renderAppQr() {
  const container = $('app-qr-code');
  if (!container || typeof window.qrcode !== 'function') return;

  const qr = window.qrcode(0, 'M');
  qr.addData(PLAY_STORE_URL);
  qr.make();
  container.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2 });
  const svg = container.querySelector('svg');
  if (svg) {
    svg.setAttribute('aria-label', 'QR code for DIU Notes Android app');
    svg.removeAttribute('width');
    svg.removeAttribute('height');
  }
}

async function initApp() {
  initTheme();
  renderAppQr();
  setupEventListeners();

  // Handle initial hash route
  const initialHash = window.location.hash.replace('#', '');
  if (['dashboard', 'explorer', 'leaderboard', 'profile', 'admin'].includes(initialHash)) {
    state.currentView = initialHash;
  }

  // Synchronously hydrate archive taxonomy from localStorage for instant folder rendering
  hydrateArchiveTaxonomyFromCache();

  // Subscribe to auth state changes
  supabase.auth.onAuthStateChange(async (_event, session) => {
    state.session = session;
    state.user = session?.user || null;

    if (state.user) {
      await Promise.all([
        fetchUserProfile(state.user),
        fetchUserUpvotes(state.user),
        fetchUserPinnedNotes(state.user),
      ]);
    } else {
      state.profile = null;
      state.userUpvotes.clear();
      state.userPinnedNotes.clear();
    }

    updateAuthUI();
    renderAllViews();
  });

  // Initial session hydration
  const { data: { session } } = await supabase.auth.getSession();
  state.session = session;
  state.user = session?.user || null;

  if (state.user) {
    await Promise.all([
      fetchUserProfile(state.user),
      fetchUserUpvotes(state.user),
      fetchUserPinnedNotes(state.user),
    ]);
  }

  updateAuthUI();
  switchView(state.currentView);
  // Kick off background SWR taxonomy refresh immediately (non-blocking if cached)
  const taxonomyPromise = fetchArchiveTaxonomy();
  await Promise.all([loadAllData(), taxonomyPromise]);
}

initApp();
