'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_AI_MODEL,
  FALLBACK_MODELS,
  buildModelGroups,
  effortToSend,
  isEffortLevel,
  isGatewayModel,
  newerModelHint,
  type ModelInfo,
} from '@/lib/model-catalog';
import { pieceNotation, type PieceNotation } from '@/lib/figurine';

// Mirrors the response of GET /api/models.
interface ModelList {
  models: ModelInfo[];
  source: 'api' | 'stale' | 'fallback';
  fetchedAt: string | null;
}
interface ModelCatalog extends ModelList {
  /** Other vendors' models via Vercel AI Gateway; null when the server can't call the gateway. */
  gateway?: ModelList | null;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'an earlier visit');

interface Settings {
  chesscom_username?: string;
  analysis_depth?: string;
  ai_analysis_verbosity?: 'brief' | 'concise' | 'detailed' | 'extensive';
  ai_model?: string;
  /** '' (or unset) means the model's own default. */
  ai_reasoning_effort?: string;
  piece_notation?: PieceNotation;
  /** The sharing bar: a game's minimum blog score to be worth sharing ('90'),
   * '0' for every finished game, 'off' to decide each game yourself. */
  blog_share_min_score?: string;
}

export default function SettingsPage() {
  const [settings, setSettings] = useState<Settings>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [isAdmin, setIsAdmin] = useState(false);

  // The dropdown starts on the built-in list so it is usable immediately, then
  // switches to the list fetched from Anthropic.
  const [catalog, setCatalog] = useState<ModelCatalog>({ models: FALLBACK_MODELS, source: 'fallback', fetchedAt: null });
  const [catalogLoading, setCatalogLoading] = useState(true);

  useEffect(() => {
    loadSettings();
    loadCatalog(false);
    fetch('/api/admin/check').then(r => r.json()).then(d => setIsAdmin(d.isAdmin)).catch(() => {});
  }, []);

  const loadCatalog = async (refresh: boolean) => {
    setCatalogLoading(true);
    try {
      const response = await fetch(refresh ? '/api/models?refresh=1' : '/api/models');
      if (!response.ok) throw new Error(`Server returned ${response.status}`);
      setCatalog(await response.json());
    } catch (error) {
      // Keep whatever list is already showing; the status line says it may be out of date.
      console.error('Error loading model list:', error);
    } finally {
      setCatalogLoading(false);
    }
  };

  const selectedModel = settings.ai_model || DEFAULT_AI_MODEL;
  const modelGroups = useMemo(
    () =>
      buildModelGroups([...catalog.models, ...(catalog.gateway?.models ?? [])], selectedModel, {
        authoritative: catalog.source !== 'fallback',
        gatewayAuthoritative: !!catalog.gateway && catalog.gateway.source !== 'fallback',
      }),
    [catalog, selectedModel]
  );
  const newerModel = useMemo(() => newerModelHint(selectedModel, catalog.models), [catalog, selectedModel]);

  // What the chosen effort becomes for the chosen model, mirroring the analysis route.
  const requestedEffort = isEffortLevel(settings.ai_reasoning_effort) ? settings.ai_reasoning_effort : null;
  const effortNote = useMemo(() => {
    if (!requestedEffort || catalogLoading) return null;
    const gatewayModels = catalog.gateway?.models ?? [];
    const sent = effortToSend(selectedModel, requestedEffort, gatewayModels);
    const name =
      [...catalog.models, ...gatewayModels].find(m => m.id === selectedModel)?.displayName ?? selectedModel;
    if (sent === requestedEffort) return null;
    if (sent) return `${name} has no "${requestedEffort}" level, so "${sent}" is used, the nearest it has.`;
    // A gateway model missing from the list may simply not have loaded yet.
    if (isGatewayModel(selectedModel) && !gatewayModels.some(m => m.id === selectedModel)) {
      return `Couldn't check which effort levels ${name} accepts, so it runs at its default.`;
    }
    return `${name} has no effort control, so it runs at its default.`;
  }, [catalog, catalogLoading, selectedModel, requestedEffort]);

  const catalogStatus = catalogLoading
    ? 'Checking for the latest models…'
    : catalog.source === 'api'
      ? `Claude models fetched from Anthropic${catalog.fetchedAt ? ` on ${when(catalog.fetchedAt)}` : ''} and refreshed automatically.`
      : catalog.source === 'stale'
        ? `Couldn't reach Anthropic just now — showing the Claude models fetched on ${when(catalog.fetchedAt)}.`
        : "Couldn't reach Anthropic — showing a built-in list of Claude models that may be out of date.";

  const gatewayStatus = catalogLoading
    ? null
    : !catalog.gateway
      ? 'Other vendors’ models need Vercel AI Gateway, which this server has no credential for.'
      : catalog.gateway.source === 'api'
        ? 'Other vendors’ models come from Vercel AI Gateway and are refreshed automatically.'
        : catalog.gateway.source === 'stale'
          ? `Couldn't reach Vercel AI Gateway just now — showing its models from ${when(catalog.gateway.fetchedAt)}.`
          : "Couldn't reach Vercel AI Gateway — only Claude models are listed.";

  const loadSettings = async () => {
    try {
      const response = await fetch('/api/settings');
      const data = await response.json();
      setSettings(data.settings || {});
    } catch (error) {
      console.error('Error loading settings:', error);
    } finally {
      setLoading(false);
    }
  };

  const saveSettings = async () => {
    setSaving(true);
    setSaveMessage('');
    
    try {
      const response = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });

      if (response.ok) {
        setSaveMessage('✓ Settings saved successfully!');
        setTimeout(() => setSaveMessage(''), 3000);
      } else {
        setSaveMessage('✗ Failed to save settings');
      }
    } catch (error) {
      console.error('Error saving settings:', error);
      setSaveMessage('✗ Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const updateSetting = (key: keyof Settings, value: any) => {
    setSettings(prev => ({ ...prev, [key]: value }));
  };

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto p-6">
        <p className="text-center text-gray-600">Loading settings...</p>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto p-6">
      <h1 className="text-3xl font-bold mb-6">Settings</h1>

      <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 space-y-6">
        {/* Chess.com Username */}
        <div>
          <label className="block text-sm font-medium mb-2">
            Chess.com Username
          </label>
          <input
            type="text"
            value={settings.chesscom_username || ''}
            onChange={(e) => updateSetting('chesscom_username', e.target.value)}
            placeholder="your_username"
            className="w-full px-3 py-2 border border-gray-300 rounded-md dark:bg-gray-700 dark:border-gray-600"
          />
          <p className="text-xs text-gray-500 mt-1">
            Used to fetch your games and determine your color in games
          </p>
        </div>

        {/* Chess pieces in text */}
        <div>
          <label htmlFor="piece-notation" className="block text-sm font-medium mb-2">
            Chess Pieces in Text
          </label>
          <select
            id="piece-notation"
            value={pieceNotation(settings.piece_notation)}
            onChange={(e) => updateSetting('piece_notation', e.target.value)}
            className="w-full px-3 py-2 border border-gray-300 rounded-md dark:bg-gray-700 dark:border-gray-600"
          >
            <option value="figurines">Symbols — ♞f3, ♝xe5, e8=♛</option>
            <option value="letters">Letters — Nf3, Bxe5, e8=Q</option>
          </select>
          <p className="text-xs text-gray-500 mt-1">
            How moves show their pieces in your diary and in your blog — readers of your blog see what you choose here.
            What you type, copy and export to Word always uses letters.
          </p>
        </div>

        {/* Analysis Depth */}
        <div>
          <label className="block text-sm font-medium mb-2">
            Engine Analysis Depth
          </label>
          <select
            value={settings.analysis_depth || '10'}
            onChange={(e) => updateSetting('analysis_depth', e.target.value)}
            className="w-full px-3 py-2 border border-gray-300 rounded-md dark:bg-gray-700 dark:border-gray-600"
          >
            <option value="8">8 (Fast)</option>
            <option value="10">10 (Default)</option>
            <option value="12">12 (Balanced)</option>
            <option value="15">15 (Deep)</option>
            <option value="18">18 (Very Deep)</option>
            <option value="20">20 (Maximum)</option>
          </select>
          <p className="text-xs text-gray-500 mt-1">
            Higher depth = more accurate but slower analysis. Depth 10-12 is recommended.
          </p>
        </div>

        {/* Blog sharing bar */}
        <div>
          <label htmlFor="blog-share-bar" className="block text-sm font-medium mb-2">
            Blog sharing bar
          </label>
          <select
            id="blog-share-bar"
            value={settings.blog_share_min_score ?? '90'}
            onChange={(e) => updateSetting('blog_share_min_score', e.target.value)}
            className="w-full px-3 py-2 border border-gray-300 rounded-md dark:bg-gray-700 dark:border-gray-600"
          >
            <option value="90">Score 90+ — only the very best (default)</option>
            <option value="75">Score 75+</option>
            <option value="65">Score 65+</option>
            <option value="50">Score 50+</option>
            <option value="0">Every finished game</option>
            <option value="off">Off — decide each game yourself</option>
          </select>
          <p className="text-xs text-gray-500 mt-1">
            Games are scored for how good a blog post they would make (commented moves, learnings, the fight,
            strong moves). A game scoring at least this is worth sharing: its blog is shared automatically
            when its post-game summary is saved, and the Games page suggests sharing it. A shared game below
            the bar is suggested for taking down. &ldquo;Off&rdquo; shares nothing automatically and suggests
            nothing — every game is your call.
          </p>
        </div>

        {/* AI Analysis Verbosity */}
        <div>
          <label className="block text-sm font-medium mb-2">
            AI Analysis Verbosity
          </label>
          <select
            value={settings.ai_analysis_verbosity || 'detailed'}
            onChange={(e) => updateSetting('ai_analysis_verbosity', e.target.value)}
            className="w-full px-3 py-2 border border-gray-300 rounded-md dark:bg-gray-700 dark:border-gray-600"
          >
            <option value="brief">Brief (1-2 sentences)</option>
            <option value="concise">Concise (2-3 sentences)</option>
            <option value="detailed">Detailed (2-3 paragraphs) - Recommended</option>
            <option value="extensive">Extensive (3-4 paragraphs)</option>
          </select>
          <p className="text-xs text-gray-500 mt-1">
            How much detail should AI provide when analyzing your thinking?
          </p>
          
          {/* Preview of verbosity levels */}
          <div className="mt-3 p-3 bg-gray-50 dark:bg-gray-700 rounded text-sm">
            <p className="font-medium mb-2">Preview:</p>
            {settings.ai_analysis_verbosity === 'brief' && (
              <p className="text-gray-600 dark:text-gray-400 italic">
                "Your castling plan was solid. The engine prefers d4 for more central control."
              </p>
            )}
            {settings.ai_analysis_verbosity === 'concise' && (
              <p className="text-gray-600 dark:text-gray-400 italic">
                "Your reasoning to castle was sound for king safety. However, with no immediate threats, d4 would gain more central space and activate your pieces more effectively."
              </p>
            )}
            {settings.ai_analysis_verbosity === 'detailed' && (
              <div className="text-gray-600 dark:text-gray-400 italic space-y-2">
                <p>
                  "Your reasoning to castle kingside was sound - king safety is a fundamental principle..."
                </p>
                <p>
                  "However, you may have overlooked that your center is still fluid..."
                </p>
                <p>
                  "The key learning point: before castling, always ask 'what is my opponent threatening?'..."
                </p>
              </div>
            )}
            {settings.ai_analysis_verbosity === 'extensive' && (
              <div className="text-gray-600 dark:text-gray-400 italic space-y-2">
                <p>
                  "Your thought process shows good awareness of king safety principles..."
                </p>
                <p>
                  "Analyzing the position in detail: your bishop on c4 and knight on f3 create a battery..."
                </p>
                <p>
                  "The engine's preference for d4 is based on several concrete factors..."
                </p>
                <p>
                  "Pattern recognition exercise: study games where central tension is maintained before castling..."
                </p>
              </div>
            )}
          </div>
        </div>

        {/* AI Model */}
        <div>
          <label className="block text-sm font-medium mb-2">
            AI Model
          </label>
          <select
            value={modelGroups.selectedValue ?? ''}
            onChange={(e) => updateSetting('ai_model', e.target.value)}
            className="w-full px-3 py-2 border border-gray-300 rounded-md dark:bg-gray-700 dark:border-gray-600"
          >
            {modelGroups.groups.map(group => (
              <optgroup key={group.label} label={group.label}>
                {group.options.map(option => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
              </optgroup>
            ))}
          </select>
          <p className="text-xs text-gray-500 mt-1">
            Choose the AI model for analyzing your chess thinking. The recommended model offers the best balance of speed, cost, and quality.
            Claude models are billed to your Anthropic account. The others run through Vercel AI Gateway and are billed to your
            Vercel account at the vendor&apos;s list price, shown per million tokens in / out.
          </p>

          {/* A newer model in the same family: suggested, never switched automatically */}
          {newerModel && (
            <div className="mt-2 p-2 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded text-xs flex items-center justify-between gap-3">
              <span>
                💡 A newer model in this family is available: <strong>{newerModel.displayName}</strong>.
                Your selection is never changed automatically — newer models can differ in cost and behaviour.
              </span>
              <button
                type="button"
                onClick={() => updateSetting('ai_model', newerModel.id)}
                className="shrink-0 px-2 py-1 bg-amber-600 text-white rounded hover:bg-amber-700"
              >
                Select it
              </button>
            </div>
          )}

          <div className="mt-2 p-2 bg-blue-50 dark:bg-blue-900/20 rounded text-xs flex items-center justify-between gap-3">
            <span>
              <strong>📚 Model list:</strong> {catalogStatus}{' '}
              {gatewayStatus && <>{gatewayStatus}{' '}</>}
              <a
                href="https://platform.claude.com/docs/en/about-claude/models/overview"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline"
              >
                Anthropic&apos;s Models Page
              </a>{' '}
              and{' '}
              <a
                href="https://vercel.com/ai-gateway/models"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline"
              >
                Vercel&apos;s model list
              </a>{' '}
              have pricing and details.
            </span>
            <button
              type="button"
              onClick={() => loadCatalog(true)}
              disabled={catalogLoading}
              className="shrink-0 px-2 py-1 border border-blue-300 dark:border-blue-700 rounded hover:bg-blue-100 dark:hover:bg-blue-900/40 disabled:opacity-50"
            >
              {catalogLoading ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>

        {/* AI Reasoning Effort */}
        <div>
          <label htmlFor="reasoning-effort" className="block text-sm font-medium mb-2">
            AI Reasoning Effort
          </label>
          <select
            id="reasoning-effort"
            value={requestedEffort ?? ''}
            onChange={(e) => updateSetting('ai_reasoning_effort', e.target.value)}
            className="w-full px-3 py-2 border border-gray-300 rounded-md dark:bg-gray-700 dark:border-gray-600"
          >
            <option value="">Model&apos;s default</option>
            <option value="low">Low — quickest and cheapest</option>
            <option value="medium">Medium</option>
            <option value="high">High — most thorough, slowest</option>
          </select>
          <p className="text-xs text-gray-500 mt-1">
            How long the model thinks before it answers. Lower effort is faster and uses fewer tokens; higher effort can
            catch more. Each move gets up to five minutes; a move that runs out of time is left without a comment rather
            than retried, so try Low or Medium if analysis drags or times out.
          </p>
          {effortNote && <p className="text-xs text-amber-700 dark:text-amber-400 mt-1">{effortNote}</p>}
        </div>

        {/* Save Button */}
        <div className="flex items-center gap-4 pt-4 border-t">
          <button
            onClick={saveSettings}
            disabled={saving}
            className="px-6 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:bg-gray-400 disabled:cursor-not-allowed"
          >
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
          
          {saveMessage && (
            <span className={`text-sm ${saveMessage.startsWith('✓') ? 'text-green-600' : 'text-red-600'}`}>
              {saveMessage}
            </span>
          )}
        </div>

        {/* Database Backup (admin only) */}
        {isAdmin && (
        <div className="pt-4 border-t">
          <h3 className="text-lg font-semibold mb-3">Database Backup</h3>
          <p className="text-sm text-gray-600 dark:text-gray-400 mb-3">
            Download a complete backup of all your data (games, journal entries, analyses, settings).
          </p>
          <button
            onClick={async () => {
              try {
                const response = await fetch('/api/backup');
                const data = await response.json();
                
                // Create downloadable JSON file
                const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `chess-diary-backup-${new Date().toISOString().split('T')[0]}.json`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
                
                setSaveMessage('✓ Backup downloaded!');
                setTimeout(() => setSaveMessage(''), 3000);
              } catch (error) {
                console.error('Backup error:', error);
                setSaveMessage('✗ Backup failed');
              }
            }}
            className="px-4 py-2 bg-green-600 text-white rounded hover:bg-green-700"
          >
            📥 Download Full Backup (JSON)
          </button>
          <p className="text-xs text-gray-500 mt-2">
            This creates a complete backup of all your data. Store it safely in case you need to restore later.
          </p>
        </div>
        )}
      </div>

      {/* Additional Info */}
      <div className="mt-6 p-4 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
        <h3 className="font-semibold mb-2">💡 Tips</h3>
        <ul className="text-sm space-y-1 text-gray-700 dark:text-gray-300">
          <li>• Start with <strong>Detailed</strong> verbosity to get comprehensive feedback</li>
          <li>• Increase analysis depth for critical games, but expect longer wait times</li>
          <li>• Your Chess.com username is needed to fetch games and determine your color</li>
        </ul>
      </div>
    </div>
  );
}
