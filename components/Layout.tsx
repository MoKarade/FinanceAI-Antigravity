import React, { Suspense } from 'react';
import { Tab, FinancialGoal, User } from '../types';
import { TAB_LABELS } from '../constants';
import {
  NAV_GROUPS,
  MOBILE_BAR_TABS,
  MOBILE_PLUS_GROUPS,
  SEARCHABLE_NAV_ITEMS,
  PROFILE_TAB,
  navItemOfTab,
  isPlanningTab,
} from './navDestinations';
import { CoupleModeBadge } from './ui/CoupleModeBadge';
import { showToast } from './ui/Toast';
import { Icon } from './ui/Icon';
import { useFinanceStore } from '../store/useFinanceStore';
import { BackupReminder } from './BackupReminder';
import { lazyWithRetry } from '../utils/lazyWithRetry';
import { isCoupleMode } from '../services/couple/netWorthByOwner';
import { HubConnexionsModal } from './future/HubConnexionsModal';
import { prefetchTab, getAdjacentTabs } from '../utils/tabPrefetch';
import { SyncStaleBanner } from './dashboard/SyncStaleBanner';

const GeminiAssistantModal = lazyWithRetry(() => import('./aiChat/GeminiAssistantModal').then(m => ({ default: m.GeminiAssistantModal })), 'GeminiAssistantModal');

interface LayoutProps {
  activeTab: Tab;
  setActiveTab: (tab: Tab) => void;
  children: React.ReactNode;
  lastUpdate: number;
  isLoading: boolean;
  isPrivacyMode: boolean;
  togglePrivacyMode: () => void;
  netWorth: number;
  monthlySavings?: number;
  financialGoals?: FinancialGoal[];
  currentValues?: { celi: number, reer: number, liquidity: number };
}

export const Layout: React.FC<LayoutProps> = ({
  activeTab,
  setActiveTab,
  children,
  lastUpdate: _lastUpdate,
  isLoading: _isLoading,
  isPrivacyMode,
  togglePrivacyMode,
  netWorth: _netWorth,
  monthlySavings: _monthlySavings = 0,
  financialGoals: _financialGoals = [],
  currentValues: _currentValues = { celi: 0, reer: 0, liquidity: 0 }
}) => {
  const [showMobileDrawer, setShowMobileDrawer] = React.useState(false);
  const [showConnexionsModal, setShowConnexionsModal] = React.useState(false);
  const [showGeminiModal, setShowGeminiModal] = React.useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [searchOpen, setSearchOpen] = React.useState(false);
  const searchContainerRef = React.useRef<HTMLDivElement>(null);

  const ongletPrecedent = React.useRef<Tab | null>(null);
  const [annonceRoute, setAnnonceRoute] = React.useState('');
  const [beamKey, setBeamKey] = React.useState(0);
  React.useEffect(() => {
    const precedent = ongletPrecedent.current;
    ongletPrecedent.current = activeTab;
    if (precedent === null || precedent === activeTab) return;
    if (typeof document !== 'undefined' && !document.documentElement.classList.contains('demarrage')) {
      setBeamKey((k) => k + 1);
    }
    setShowMobileDrawer(false);
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function' && !/jsdom/i.test(navigator.userAgent)) {
      try {
        window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
      } catch {
        // Environnement sans implémentation native de scrollTo
      }
    }
    const mainEl = document.getElementById('main');
    if (mainEl) {
      mainEl.scrollTop = 0;
      mainEl.focus({ preventScroll: true });
    }
    setAnnonceRoute(TAB_LABELS[activeTab]);
  }, [activeTab]);

  // Préchargement automatique des onglets adjacents dès qu'on arrive sur un onglet
  const { prev: prevTab, next: nextTab } = React.useMemo(() => getAdjacentTabs(activeTab), [activeTab]);
  React.useEffect(() => {
    prefetchTab(prevTab);
    prefetchTab(nextTab);
  }, [prevTab, nextTab]);

  React.useEffect(() => {
    if (!searchOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!searchContainerRef.current?.contains(e.target as Node)) {
        setSearchOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [searchOpen]);

  const isNavActive = (tab: Tab) => navItemOfTab(activeTab)?.tab === tab;
  const itemsMobilePlus = MOBILE_PLUS_GROUPS;
  const surPagePlus = !MOBILE_BAR_TABS.includes(navItemOfTab(activeTab)?.tab ?? activeTab);

  const groupeActif = isPlanningTab(activeTab)
    ? { label: 'Planification' }
    : NAV_GROUPS.find((g) =>
        g.items.some((it) => it.tab === activeTab || it.alsoActiveFor?.includes(activeTab)),
      );

  const panneauPlusRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!showMobileDrawer) return;
    panneauPlusRef.current?.querySelector<HTMLElement>('button, a')?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setShowMobileDrawer(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showMobileDrawer]);

  const coupleConfig = useFinanceStore(s => s.config);
  const assets = useFinanceStore(s => s.assets);
  const setAppState = useFinanceStore(s => s.setAppState);
  const isCouple = isCoupleMode(coupleConfig?.users);
  const toggleCoupleMode = () => {
    if (!coupleConfig) return;
    const users: User[] = coupleConfig.users as User[];
    if (isCouple) {
      setAppState({ config: { ...coupleConfig, users: [users[0]] as unknown as [User, User] } });
      return;
    }
    showToast('Définis d\'abord ton conjoint (nom + âge) dans Profil pour passer en couple.', 'info');
    setActiveTab(Tab.PROFILE);
  };

  const prenoms = ((coupleConfig?.users ?? []) as User[])
    .map((u) => (u?.name ?? '').replace(/\s*\(test\)\s*$/i, '').trim())
    .filter(Boolean);
  const libelleProfil = prenoms.length ? prenoms.join(' et ') : 'Profil';
  const initiales = prenoms.length ? prenoms.map((n) => n[0]!.toUpperCase()).join('').slice(0, 2) : 'P';

  const resultatsRecherche = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const pagesFiltrees = q
      ? SEARCHABLE_NAV_ITEMS.filter((d) => d.label.toLowerCase().includes(q) || d.group.toLowerCase().includes(q))
      : SEARCHABLE_NAV_ITEMS.slice(0, 6);
    const titresFiltres = q
      ? (assets ?? [])
          .filter((a) => (a.symbol && a.symbol.toLowerCase().includes(q)) || a.name.toLowerCase().includes(q))
          .slice(0, 4)
      : [];
    return { pagesFiltrees, titresFiltres };
  }, [searchQuery, assets]);

  const largeurSidebar = isSidebarCollapsed ? 'w-[72px]' : 'w-[232px]';
  const margeMain = isSidebarCollapsed ? 'lg:ml-[72px]' : 'lg:ml-[232px]';

  return (
    <div className={`min-h-screen flex flex-col md:flex-row text-ink-100 font-sans ${isPrivacyMode ? 'privacy-active' : ''}`}>
      {beamKey > 0 && <div key={beamKey} aria-hidden="true" className="gf-futuristic-beam" />}
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-200 focus:px-4 focus:py-2 focus:rounded-card focus:bg-primary focus:text-dark focus:font-bold"
      >
        Aller au contenu principal
      </a>

      <div role="status" aria-live="polite" className="sr-only">{annonceRoute}</div>

      <style>{`
        .privacy-active .privacy-blur {
            filter: blur(8px) !important;
            opacity: 0.5 !important;
            transition: all 0.3s ease;
            user-select: none !important;
        }
        .privacy-active table td:nth-child(n+2):not(:last-child) {
            filter: blur(5px) !important;
            opacity: 0.6 !important;
        }
        .privacy-active .recharts-cartesian-axis-tick-value tspan,
        .privacy-active .recharts-tooltip-item-value,
        .privacy-active .recharts-tooltip-label,
        .privacy-active .recharts-legend-item-text {
            filter: blur(6px) !important;
            opacity: 0.3 !important;
            color: transparent !important;
        }
        .privacy-active input[type="number"],
        .privacy-active input[type="range"] + span,
        .privacy-active .font-mono {
            filter: blur(6px) !important;
            opacity: 0.6 !important;
        }
      `}</style>

      {/* Barre latérale bureau (≥ lg) : repliable, icônes + indicateurs animés + préchargement au survol */}
      <aside data-vt-shell="sidebar" className={`hidden lg:flex fixed top-0 left-0 bottom-0 z-40 ${largeurSidebar} flex-col gap-2.5 bg-fond border-r border-bordure px-3 pb-3 transition-[width] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] pt-3.5`}>
        <div className="flex items-center justify-between px-1.5" title={`v${__APP_VERSION__} • ${__GIT_SHA__} — build ${__BUILD_DATE__}`}>
          <div className="flex items-center gap-2 min-w-0">
            <img src="/icon.svg" alt="" width={32} height={32} className="w-[32px] h-[32px] rounded-[9px] shrink-0" aria-hidden="true" />
            <p className="sr-only">FinanceAI</p>
          </div>
          <button
            type="button"
            onClick={() => setIsSidebarCollapsed((v) => !v)}
            aria-label={isSidebarCollapsed ? 'Déplier le menu latéral' : 'Replier le menu latéral'}
            title={isSidebarCollapsed ? 'Déplier le menu latéral' : 'Replier le menu latéral'}
            className="touch-target h-8 w-8 rounded-lg flex items-center justify-center text-ink-400 hover:text-ink-50 hover:bg-surface-douce focus-ring shrink-0"
          >
            <Icon name={isSidebarCollapsed ? 'chevron-right' : 'chevron-left'} size={15} aria-hidden="true" />
          </button>
        </div>

        <nav aria-label="Navigation principale" className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-2.5 pr-0.5">
          {NAV_GROUPS.map((group) => (
            <div key={group.id} className="flex flex-col gap-1">
              <p className={isSidebarCollapsed ? 'sr-only' : 'px-2.5 pb-1 text-[11px] font-semibold tracking-[0.08em] uppercase text-ink-400'}>
                {group.label}
              </p>
              {group.items.map((item) => {
                const actif = isNavActive(item.tab);
                return (
                  <button
                    key={item.tab}
                    type="button"
                    onClick={() => setActiveTab(item.tab)}
                    onPointerDown={() => void prefetchTab(item.tab)}
                    onMouseEnter={() => void prefetchTab(item.tab)}
                    onFocus={() => void prefetchTab(item.tab)}
                    title={isSidebarCollapsed ? item.label : undefined}
                    aria-current={actif ? 'page' : undefined}
                    className={`touch-target gf-nav-item group h-9 px-2.5 rounded-[10px] flex items-center gap-2.5 text-left active:scale-[0.98] transition-[background-color,color,border-color,transform] duration-150 focus-ring ${
                      isSidebarCollapsed ? 'justify-center text-[0px]' : 'text-body'
                    } ${
                      actif ? 'gf-nav-item-active text-ink-50 font-semibold' : 'text-ink-300 hover:bg-surface-douce hover:text-ink-50'
                    }`}
                  >
                    <Icon
                      name={item.icon}
                      size={16}
                      aria-hidden="true"
                      className={`shrink-0 ${
                        actif ? 'text-repere' : 'text-ink-400 group-hover:text-ink-100'
                      }`}
                    />
                    {item.label}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="flex flex-col gap-2 shrink-0 pt-2 border-t border-bordure">
          <button
            type="button"
            onClick={() => setShowConnexionsModal(true)}
            title={isSidebarCollapsed ? 'Importer / Synchroniser' : undefined}
            className="touch-target h-10 px-2.5 rounded-xl flex items-center justify-center gap-2 text-meta font-semibold gf-delta-neutral hover:opacity-90 transition-opacity focus-ring"
          >
            <Icon name="cloud" size={16} className="shrink-0" aria-hidden="true" />
            <span className={isSidebarCollapsed ? 'sr-only' : 'truncate'}>+ Importer / Sync</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab(PROFILE_TAB)}
            onPointerDown={() => void prefetchTab(PROFILE_TAB)}
            onMouseEnter={() => void prefetchTab(PROFILE_TAB)}
            onFocus={() => void prefetchTab(PROFILE_TAB)}
            title={isSidebarCollapsed ? `${libelleProfil} · Profil` : undefined}
            aria-current={activeTab === PROFILE_TAB ? 'page' : undefined}
            className={`touch-target gf-nav-item h-11 px-2 rounded-xl flex items-center gap-2.5 text-left text-body active:scale-[0.98] transition-[background-color,color,border-color,transform] duration-150 focus-ring border ${
              activeTab === PROFILE_TAB ? 'gf-nav-item-active text-ink-50 font-semibold' : 'border-bordure text-ink-200 hover:bg-surface-douce'
            }`}
          >
            <span className="w-7 h-7 rounded-full bg-surface-douce flex items-center justify-center text-meta font-bold text-primary shrink-0" aria-hidden="true">{initiales}</span>
            <span className={isSidebarCollapsed ? 'sr-only' : 'truncate'}>{libelleProfil} · Profil</span>
          </button>
          <div className={`flex items-center ${isSidebarCollapsed ? 'flex-col gap-1.5' : 'gap-1'}`}>
            <button
              type="button"
              onClick={togglePrivacyMode}
              aria-label={isPrivacyMode ? 'Quitter le mode discret' : 'Activer le mode discret'}
              aria-pressed={isPrivacyMode}
              title="Mode discret"
              className={`touch-target h-9 px-2.5 rounded-[10px] flex items-center gap-2 text-meta transition-colors focus-ring ${
                isPrivacyMode ? 'bg-surface-douce text-ink-50' : 'text-ink-400 hover:bg-surface-douce hover:text-ink-50'
              }`}
            >
              <Icon name={isPrivacyMode ? 'eye-off' : 'eye'} size={16} className="shrink-0" />
              <span className={isSidebarCollapsed ? 'sr-only' : ''}>{isPrivacyMode ? 'Quitter discret' : 'Discret'}</span>
            </button>
            {isCouple && (
              <button
                type="button"
                onClick={toggleCoupleMode}
                aria-pressed={isCouple}
                title="Mode Couple actif — cliquer pour repasser en Individuel"
                className="touch-target inline-flex items-center justify-center rounded-full hover:opacity-80 transition-opacity focus-ring"
              >
                <CoupleModeBadge compact />
              </button>
            )}
          </div>
        </div>
      </aside>

      {/* Contenu principal avec barre supérieure épurée style Google Finance */}
      <main
        id="main"
        tabIndex={-1}
        className={`flex-1 min-w-0 ${margeMain} transition-[margin-left] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] px-3 sm:px-4 lg:px-6 pb-20 lg:pb-6 pt-1.5 sm:pt-3 lg:pt-4 min-h-dvh relative z-0 focus:outline-hidden`}
      >
        <div className="w-full min-w-0 max-w-[1600px] mx-auto space-y-2 sm:space-y-3.5 lg:space-y-4">
          {/* Barre supérieure unique : fil d'Ariane + barre de recherche directe (masquée sur Accueil qui possède déjà son Omnibox) */}
          {activeTab !== Tab.DASHBOARD && (
          <div ref={searchContainerRef} className="relative pb-1.5 sm:pb-2.5 border-b border-bordure">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0 flex-1 sm:flex-none sm:shrink-0">
                {surPagePlus && (
                  <button
                    type="button"
                    onClick={() => setShowMobileDrawer(true)}
                    className="touch-target lg:hidden px-1.5 min-h-11 min-w-11 inline-flex items-center text-meta text-ink-400 hover:text-ink-100 focus-ring rounded-sm shrink-0"
                  >
                    ‹ Plus
                  </button>
                )}
                <div className="flex items-center gap-1.5 text-[11px] sm:text-xs text-ink-400 truncate min-w-0">
                  <span className="font-semibold uppercase tracking-wider text-repere shrink-0">
                    {groupeActif ? groupeActif.label : 'Dossier'}
                  </span>
                  <span aria-hidden="true">/</span>
                  <span className="font-semibold text-ink-100 truncate">{TAB_LABELS[activeTab]}</span>
                </div>
              </div>

              <div className="hidden sm:block relative sm:w-80 lg:w-96 shrink-0">
                <div className="relative flex items-center gf-omnibox-pill px-3 h-10">
                  <Icon name="search" size={14} className="text-ink-400 pointer-events-none shrink-0" aria-hidden="true" />
                  <input
                    type="search"
                    value={searchQuery}
                    onFocus={() => setSearchOpen(true)}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setSearchOpen(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setSearchOpen(false);
                      } else if (e.key === 'Enter' && resultatsRecherche.pagesFiltrees[0]) {
                        setActiveTab(resultatsRecherche.pagesFiltrees[0].tab);
                        setSearchOpen(false);
                        setSearchQuery('');
                      }
                    }}
                    placeholder="Rechercher page, titre…"
                    aria-label="Rechercher une page, un titre ou une opération"
                    className="touch-target champ-nu w-full h-9 pl-2 pr-1 text-xs text-ink-50 placeholder:text-ink-400"
                  />
                </div>
              </div>

              <button
                type="button"
                onClick={() => setSearchOpen((v) => !v)}
                aria-label="Ouvrir la recherche rapide"
                aria-expanded={searchOpen}
                className="touch-target min-h-11 min-w-11 sm:hidden rounded-full border border-bordure bg-surface inline-flex items-center justify-center text-ink-200 hover:text-ink-50 focus-ring shrink-0"
              >
                <Icon name="search" size={16} aria-hidden="true" />
              </button>
            </div>

            {searchOpen && (
              <div
                role="listbox"
                aria-label="Résultats de recherche rapide"
                className="gf-popover-in absolute right-0 mt-1.5 w-full sm:w-80 lg:w-96 rounded-2xl bg-surface border border-bordure-champ shadow-2xl py-2 z-50 divide-y divide-bordure"
              >
                <div className="px-2.5 pb-2 sm:hidden">
                  <div className="relative flex items-center gf-omnibox-pill px-3 h-11">
                    <Icon name="search" size={15} className="text-ink-400 pointer-events-none shrink-0" aria-hidden="true" />
                    <input
                      type="search"
                      autoFocus
                      value={searchQuery}
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        setSearchOpen(true);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setSearchOpen(false);
                        } else if (e.key === 'Enter' && resultatsRecherche.pagesFiltrees[0]) {
                          setActiveTab(resultatsRecherche.pagesFiltrees[0].tab);
                          setSearchOpen(false);
                          setSearchQuery('');
                        }
                      }}
                      placeholder="Rechercher page, titre…"
                      aria-label="Rechercher une page, un titre ou une opération"
                      className="touch-target champ-nu w-full h-10 pl-2 pr-1 text-sm text-ink-50 placeholder:text-ink-400"
                    />
                  </div>
                </div>

                <div className="px-2 pb-1">
                  <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-ink-400">Pages</p>
                  {resultatsRecherche.pagesFiltrees.map((dest) => (
                    <button
                      key={dest.tab}
                      type="button"
                      onClick={() => {
                        setActiveTab(dest.tab);
                        setSearchOpen(false);
                        setSearchQuery('');
                      }}
                      onMouseEnter={() => prefetchTab(dest.tab)}
                      className="touch-target w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-xs text-ink-100 hover:bg-surface-douce focus-ring"
                    >
                      <span className="flex items-center gap-2">
                        <Icon name={dest.icon} size={14} className="text-repere" aria-hidden="true" />
                        <span className="font-medium text-ink-50">{dest.label}</span>
                      </span>
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-full gf-delta-neutral">{dest.group}</span>
                    </button>
                  ))}
                </div>

                {!isPrivacyMode && resultatsRecherche.titresFiltres.length > 0 && (
                  <div className="px-2 pt-2">
                    <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-ink-400">Titres en portefeuille</p>
                    {resultatsRecherche.titresFiltres.map((asset, idx) => (
                      <button
                        key={`${asset.symbol}-${idx}`}
                        type="button"
                        onClick={() => {
                          setActiveTab(Tab.INVESTMENTS);
                          setSearchOpen(false);
                          setSearchQuery('');
                        }}
                        className="touch-target w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-xs text-ink-100 hover:bg-surface-douce focus-ring"
                      >
                        <span className="font-semibold font-mono text-repere">{asset.symbol || asset.name}</span>
                        <span className="text-[11px] text-ink-300 truncate max-w-[160px]">{asset.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          )}

          <SyncStaleBanner />
          <BackupReminder onNavigateToSettings={() => setActiveTab(Tab.SETTINGS)} />
          {children}
        </div>
      </main>

      {/* Barre du bas (mobile, < lg) : Accueil, Futur, Placements, Budget, Plus. Cibles ≥ 44 px. */}
      <nav aria-label="Navigation mobile" className="lg:hidden fixed bottom-0 left-0 right-0 h-[64px] z-100 grid grid-cols-5 px-1.5 pt-1 pb-1.5 pb-safe bg-fond/95 backdrop-blur-md border-t border-bordure">
        {MOBILE_BAR_TABS.map((tab) => {
          const item = navItemOfTab(tab)!;
          const isCurrent = activeTab === tab || Boolean(item.alsoActiveFor?.includes(activeTab));
          const actif = isCurrent && !showMobileDrawer;
          return (
            <button
              key={tab}
              type="button"
              onClick={() => { setActiveTab(tab); setShowMobileDrawer(false); }}
              onPointerDown={() => void prefetchTab(tab)}
              onMouseEnter={() => void prefetchTab(tab)}
              onTouchStart={() => void prefetchTab(tab)}
              aria-current={isCurrent ? 'page' : undefined}
              className={`touch-target flex flex-col items-center justify-center gap-0.5 text-[11px] active:scale-[0.98] transition-[background-color,color,border-color,transform] duration-150 focus-ring rounded-xl ${actif ? 'text-ink-50 font-semibold bg-repere-doux border border-bordure' : 'text-ink-400 hover:text-ink-200'}`}
            >
              <Icon name={item.icon} size={20} aria-hidden="true" className={actif ? 'text-repere' : ''} />
              {item.label}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => setShowMobileDrawer((v) => !v)}
          aria-label="Plus d'options"
          aria-expanded={showMobileDrawer}
          className={`touch-target flex flex-col items-center justify-center gap-0.5 text-[11px] active:scale-[0.98] transition-[background-color,color,border-color,transform] duration-150 focus-ring rounded-xl ${showMobileDrawer || surPagePlus ? 'text-ink-50 font-semibold bg-repere-doux border border-bordure' : 'text-ink-400 hover:text-ink-200'}`}
        >
          <Icon name="more" size={20} aria-hidden="true" className={showMobileDrawer || surPagePlus ? 'text-repere' : ''} />
          Plus
        </button>
      </nav>

      {/* Menu « Plus » (mobile) : un écran à part entière, au-dessus du contenu, sous la barre du bas. */}
      {showMobileDrawer && (
        <div ref={panneauPlusRef} className="lg:hidden fixed inset-x-0 bottom-[64px] top-0 z-90 bg-fond overflow-y-auto px-4 pt-4 pb-6 flex flex-col gap-3.5 gf-drawer-sheet">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-bold text-ink-50">Plus</h2>
          </div>
          <button
            type="button"
            onClick={() => { setActiveTab(PROFILE_TAB); setShowMobileDrawer(false); }}
            onPointerDown={() => void prefetchTab(PROFILE_TAB)}
            onMouseEnter={() => void prefetchTab(PROFILE_TAB)}
            aria-current={activeTab === PROFILE_TAB ? 'page' : undefined}
            className="touch-target h-[54px] px-3.5 rounded-[14px] bg-surface border border-bordure flex items-center gap-3 text-left active:scale-[0.98] transition-transform duration-150 focus-ring"
          >
            <span className="w-8 h-8 rounded-full bg-surface-douce flex items-center justify-center text-meta font-bold text-primary shrink-0" aria-hidden="true">{initiales}</span>
            <span className="flex-1 min-w-0 flex flex-col">
              <span className="font-semibold text-ink-50 truncate">{libelleProfil}</span>
              <span className="text-meta text-ink-400">Profil</span>
            </span>
            <span className="text-ink-400" aria-hidden="true">›</span>
          </button>
          <div role="navigation" aria-label="Autres destinations" className="flex flex-col gap-3 stagger-in">
            {itemsMobilePlus.map((group) => (
              <section key={group.id} className="flex flex-col">
                <h3 className="px-1 pb-1.5 text-[11px] font-semibold tracking-[0.08em] uppercase text-ink-400">{group.label}</h3>
                <div className="grid grid-cols-2 gap-1.5">
                  {group.items.map((item) => (
                    <button
                      key={item.tab}
                      type="button"
                      onClick={() => { setActiveTab(item.tab); setShowMobileDrawer(false); }}
                      onPointerDown={() => void prefetchTab(item.tab)}
                      onMouseEnter={() => void prefetchTab(item.tab)}
                      onTouchStart={() => void prefetchTab(item.tab)}
                      aria-current={isNavActive(item.tab) ? 'page' : undefined}
                      className={`touch-target w-full h-[48px] px-3 rounded-xl border border-bordure flex items-center justify-between text-left text-xs font-medium active:scale-[0.98] transition-[background-color,border-color,transform] duration-150 focus-ring ${isNavActive(item.tab) ? 'text-ink-50 font-semibold bg-surface-douce border-bordure-champ' : 'bg-surface text-ink-100 hover:bg-surface-douce'}`}
                    >
                      <span className="flex items-center gap-2 min-w-0 truncate">
                        <Icon name={item.icon} size={16} aria-hidden="true" className={`shrink-0 ${isNavActive(item.tab) ? 'text-repere' : 'text-ink-400'}`} />
                        <span className="truncate">{item.label}</span>
                      </span>
                      <span className="text-ink-400 shrink-0 ml-1" aria-hidden="true">›</span>
                    </button>
                  ))}
                </div>
              </section>
            ))}
          </div>
          <section className="flex flex-col">
            <h3 className="px-1 pb-1.5 text-[11px] font-semibold tracking-[0.08em] uppercase text-ink-400">Préférences</h3>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={togglePrivacyMode}
                aria-label={isPrivacyMode ? 'Quitter le mode discret' : 'Activer le mode discret'}
                aria-pressed={isPrivacyMode}
                className="touch-target w-full h-[48px] px-3 rounded-xl bg-surface border border-bordure flex items-center justify-between text-xs text-ink-100 focus-ring"
              >
                <span className="flex items-center gap-1.5 truncate"><Icon name={isPrivacyMode ? 'eye-off' : 'eye'} size={16} aria-hidden="true" />Mode discret</span>
                <span className="text-[11px] text-ink-400">{isPrivacyMode ? 'actif' : 'inactif'}</span>
              </button>
              {isCouple ? (
                <button
                  type="button"
                  onClick={toggleCoupleMode}
                  aria-pressed={isCouple}
                  className="touch-target w-full h-[48px] px-3 rounded-xl bg-surface border border-bordure flex items-center justify-between text-xs text-ink-100 focus-ring"
                >
                  <span>Ménage</span>
                  <CoupleModeBadge compact />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => { setActiveTab(Tab.PROFILE); setShowMobileDrawer(false); }}
                  className="touch-target w-full h-[48px] px-3 rounded-xl bg-surface border border-bordure flex items-center justify-between text-xs text-ink-100 hover:bg-surface-douce focus-ring"
                >
                  <span>Option couple</span>
                  <span className="text-[11px] text-ink-400">Solo ›</span>
                </button>
              )}
            </div>
          </section>
        </div>
      )}

      <HubConnexionsModal
        isOpen={showConnexionsModal}
        onClose={() => setShowConnexionsModal(false)}
      />

      {!showGeminiModal && (
        <button
          type="button"
          data-vt-shell="ai-fab"
          onClick={() => setShowGeminiModal(true)}
          aria-label="Ouvrir le conseiller financier Gemini"
          className="touch-target min-h-11 gf-fab-in fixed right-4 bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))] md:right-6 md:bottom-6 z-40 inline-flex items-center gap-2 px-4 py-2.5 rounded-full bg-surface border border-bordure-champ text-ink-50 hover:bg-surface-douce shadow-lg text-meta font-semibold active:scale-95 transition-[background-color,border-color,box-shadow,transform] duration-150 focus-ring cursor-pointer"
        >
          <Icon name="sparkles" size={16} className="text-repere shrink-0" aria-hidden="true" />
          <span>Conseiller IA</span>
        </button>
      )}

      {showGeminiModal && (
        <Suspense fallback={null}>
          <GeminiAssistantModal
            isOpen={showGeminiModal}
            onClose={() => setShowGeminiModal(false)}
          />
        </Suspense>
      )}
    </div>
  );
};
