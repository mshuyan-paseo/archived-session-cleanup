/**
 * Faithful browser host doubles for the archived-session-cleanup verify:ui gate
 * (dispatch 82-B1, R26 G2). Aliased by esbuild over `react-native`,
 * `@getpaseo/plugin`, `@getpaseo/plugin/client` and `@getpaseo/plugin/client/ui`
 * so the REAL plugin client renders into a real DOM with a real layout engine.
 *
 * PROVENANCE (Paseo 0.22.1 desktop web bundle, read-only probe 2026-12-21):
 *  - PageLayout (index bundle module 2033): container {flex:1, surface0};
 *    ScrollView style {flex:1}, contentContainerStyle ONLY {paddingBottom:
 *    safeArea.bottom} (no flexGrow); content View {padding:spacing[4],
 *    paddingTop:spacing[6], width:'100%', maxWidth:720, alignSelf:'center'} —
 *    auto height. The host owns scrolling; plugin settings screens must not
 *    nest a ScrollView.
 *  - SettingsCard (module 779): settingsStyles.card {surface1, borderRadius.lg=8,
 *    borderWidth:1, border, overflow:hidden}; Children.toArray over DIRECT
 *    children, one wrapper View per child, rowBorder {borderTopWidth:1} on all
 *    but the first.
 *  - SettingsRow (module 779 + 782 + 783): card-mode baseRow =
 *    createCardRowGeometry {flexDirection:row, alignItems:center,
 *    justifyContent:space-between, paddingVertical:16, paddingHorizontal:16,
 *    minHeight: SWITCH_HEIGHT(pointer 20)+32 = 52} + adaptiveRow {flexWrap:wrap,
 *    columnGap:12, rowGap:12}; lead {flexDirection:row, alignItems:center, gap:12,
 *    flexGrow:999, flexShrink:1, minWidth:0, flexBasis: hinted?120:100};
 *    labelColumn {flexGrow:1, flexShrink:1, minWidth:0}; title {foreground,
 *    fontSize.base=14}; hint {foregroundMuted, fontSize.sm=12, marginTop:4};
 *    error {statusDanger, fontSize.sm=12, marginTop:4, role=alert}; control slot
 *    {flexGrow:0, flexShrink:1, minWidth:0, maxWidth:'100%'} (fill: flexGrow:1,
 *    flexBasis:240).
 *  - SettingsAction = SettingsRow + Button variant outline (module 1551):
 *    {flexDirection:row, alignItems:center, justifyContent:center, gap:8,
 *    borderRadius.full=9999, borderWidth:1, borderColor:borderAccent,
 *    backgroundColor:transparent, minHeight: CONTROL_HEIGHTS.md(pointer)=32,
 *    paddingHorizontal:spacing[4]=16}; text {foreground, fontSize.base=14,
 *    fontWeight.medium='500'}; disabled opacity 0.5.
 *  - Modal.Content desktop (module 1508): overlay absoluteFill rgba(0,0,0,0.55)
 *    center padding spacing[6]=24; desktopCard {overflow:hidden, width:'100%',
 *    maxWidth:520, maxHeight:'85%', flexShrink:1, minHeight:0, surface0,
 *    borderRadius.xl=12, borderWidth:1, borderAccent}; scrollable default true →
 *    desktopScrollContainer {flexGrow:1, flexShrink:1, minHeight:0,
 *    position:relative} → ScrollView desktopScroll {flexShrink:1, minHeight:0}
 *    contentContainerStyle {flexGrow:1} → sheetContent {padding:24, gap:16} +
 *    contentGrow {flexGrow:1}; headerRow {minHeight:64, paddingHorizontal:24,
 *    paddingVertical:16, gap:8}.
 *  - Theme scale (module ~610246): spacing {1:4,2:8,3:12,4:16,6:24}, fontSize
 *    {sm:12,base:14,lg:16,xl:18}, borderRadius {lg:8,xl:12,full:9999},
 *    fontWeight {medium:'500'}, opacity {50:.5}; light colors surface0 #ffffff,
 *    surface1 #fafafa, surface2 #f4f4f5, foreground #1a1a1e, foregroundMuted
 *    #71717a, accent #20744A, destructive #b04138.
 *  - RN Web style processing converts numeric lineHeight to px (module 976
 *    `lineHeight:'px'`); the Text double below does the same.
 *
 * The RPC double models server/operation-manager.ts semantics: single-flight
 * background tasks, <50ms op.start fast return, fresh snapshot copy per
 * op.status poll, cooperative cancel (current item finishes, remainder kept),
 * the P4 hard-delete gate (dryRun:false + irreversible category requires a
 * non-empty confirmTargetIds) and audit-log writes on every real deletion.
 * `dataVersion` counts ONLY RPC-driven mutations so dry-run zero-change
 * assertions are exact.
 */
import React, {
  Children, createContext, forwardRef, isValidElement, useContext, useState,
} from 'react';
import { createPortal } from 'react-dom';

// ---------------------------------------------------------------------------
// theme + layout contexts (host injects theme into every Settings* component)
// ---------------------------------------------------------------------------
export const lightTheme = {
  colors: {
    surface0: '#ffffff', surface1: '#fafafa', surface2: '#f4f4f5', surface3: '#e4e4e7',
    foreground: '#1a1a1e', foregroundMuted: '#71717a', border: '#e4e4e7',
    borderAccent: '#a1a1aa', accent: '#20744A', accentForeground: '#ffffff',
    statusDanger: '#b04138', statusSuccess: '#20744A', statusWarning: '#d4a44a',
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 18 },
};
export const ThemeContext = createContext(lightTheme);
export const CompactContext = createContext(false);

// ---------------------------------------------------------------------------
// RN → CSS style conversion (RN Web parity: numeric lineHeight is px)
// ---------------------------------------------------------------------------
const DROP_PROPS = new Set([
  'shadowColor', 'shadowOffset', 'shadowOpacity', 'shadowRadius', 'elevation',
  'includeFontPadding', 'textAlignVertical', 'resizeMode', 'objectFit',
  'placeholderTextColor', 'selectionColor', 'underlineColorAndroid',
  'overlayColor', 'tintColor',
]);
const EXPAND = {
  paddingHorizontal: ['paddingLeft', 'paddingRight'],
  paddingVertical: ['paddingTop', 'paddingBottom'],
  marginHorizontal: ['marginLeft', 'marginRight'],
  marginVertical: ['marginTop', 'marginBottom'],
};
export function flat(style) {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flat));
  if (typeof style === 'function') return flat(style({ pressed: false, hovered: false, focused: false }));
  return style && typeof style === 'object' ? style : {};
}
export function toCss(style) {
  const src = flat(style);
  const out = {};
  for (const [key, value] of Object.entries(src)) {
    if (value == null || DROP_PROPS.has(key)) continue;
    if (EXPAND[key]) { for (const k of EXPAND[key]) out[k] = value; continue; }
    if (key === 'lineHeight' && typeof value === 'number') { out.lineHeight = `${value}px`; continue; }
    if (key === 'fontWeight' && typeof value === 'number') { out.fontWeight = String(value); continue; }
    out[key] = value;
  }
  return out;
}

/** Only data-/aria- hooks and plain id/title reach the DOM (RN-only props never leak). */
function domExtras(rest) {
  const out = {};
  for (const [key, value] of Object.entries(rest)) {
    if (key.startsWith('data-') || key.startsWith('aria-') || key === 'id' || key === 'title') out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// react-native doubles (RN Web base styles; testID → data-testid)
// ---------------------------------------------------------------------------
const VIEW_BASE = {
  alignItems: 'stretch', border: '0 solid black', boxSizing: 'border-box',
  display: 'flex', flexBasis: 'auto', flexDirection: 'column', flexShrink: 0,
  margin: 0, minHeight: 0, minWidth: 0, padding: 0, position: 'relative', zIndex: 0,
};
export const View = forwardRef(function View({ children, style, testID, accessibilityLabel, accessibilityRole, accessibilityState, ...rest }, ref) {
  return (
    <div ref={ref} data-testid={testID} aria-label={accessibilityLabel} role={accessibilityRole}
      aria-disabled={accessibilityState?.disabled || undefined}
      style={{ ...VIEW_BASE, ...toCss(style) }} {...domExtras(rest)}>{children}</div>
  );
});
export function Text({ children, style, numberOfLines, accessibilityRole, accessibilityLabel, testID, ...rest }) {
  const clamp = numberOfLines ? {
    display: '-webkit-box', WebkitLineClamp: numberOfLines, WebkitBoxOrient: 'vertical', overflow: 'hidden',
  } : {};
  return (
    <span data-testid={testID} role={accessibilityRole} aria-label={accessibilityLabel}
      style={{ boxSizing: 'border-box', margin: 0, padding: 0, whiteSpace: 'pre-wrap', overflowWrap: 'break-word', ...clamp, ...toCss(style) }} {...domExtras(rest)}>{children}</span>
  );
}
export function Pressable({ children, style, onPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState, testID, hitSlop, ...rest }) {
  const state = accessibilityState ?? {};
  const isDisabled = Boolean(disabled || state.disabled);
  return (
    <div role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} data-testid={testID}
      aria-disabled={isDisabled || undefined}
      aria-checked={accessibilityRole === 'checkbox' || accessibilityRole === 'radio' || accessibilityRole === 'switch' ? (state.checked === 'mixed' ? 'mixed' : Boolean(state.checked)) : undefined}
      aria-selected={accessibilityRole === 'tab' ? Boolean(state.selected) : undefined}
      aria-expanded={state.expanded}
      onClick={isDisabled ? undefined : onPress}
      style={{ ...VIEW_BASE, cursor: isDisabled ? 'default' : 'pointer', ...toCss(style) }} {...domExtras(rest)}>{children}</div>
  );
}
export function ScrollView({ children, style, contentContainerStyle, testID, ...rest }) {
  return (
    <div data-scrollview="true" data-testid={testID}
      style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, overflowY: 'auto', position: 'relative', ...toCss(style) }} {...domExtras(rest)}>
      <div data-scrollview-content="true" style={{ display: 'flex', flexDirection: 'column', ...toCss(contentContainerStyle) }}>{children}</div>
    </div>
  );
}
export function ActivityIndicator({ color, size = 'small' }) {
  const px = size === 'large' ? 36 : 20;
  return <span data-activity-indicator="true" style={{ display: 'inline-block', width: px, height: px, flexShrink: 0, borderRadius: '50%', border: `2px solid ${color ?? '#888'}`, borderTopColor: 'transparent', boxSizing: 'border-box' }} />;
}
export function TextInput({ style, defaultValue, value, onChangeText, placeholder, editable, accessibilityLabel, secureTextEntry, testID, ...rest }) {
  return (
    <input type={secureTextEntry ? 'password' : 'text'} aria-label={accessibilityLabel} data-testid={testID}
      placeholder={placeholder} disabled={editable === false}
      {...(value !== undefined ? { value } : { defaultValue: defaultValue ?? '' })}
      onChange={(event) => onChangeText?.(event.target.value)}
      style={{ boxSizing: 'border-box', font: 'inherit', ...toCss(style) }} {...domExtras(rest)} />
  );
}
export const Platform = { OS: 'web', Version: 'test' };

// ---------------------------------------------------------------------------
// @getpaseo/plugin root double
// ---------------------------------------------------------------------------
export const defineRpc = (contract) => contract;
export const defineSettings = (definition) => definition;
export const defineSubscription = (contract) => contract;

// ---------------------------------------------------------------------------
// host Settings* doubles (0.22.1 geometry provenance above)
// ---------------------------------------------------------------------------
export function SettingsCard({ children, testID }) {
  const theme = useContext(ThemeContext);
  return (
    <View testID={testID} data-settings-card="true" style={{
      backgroundColor: theme.colors.surface1, borderRadius: 8, borderWidth: 1,
      borderColor: theme.colors.border, overflow: 'hidden',
    }}>
      {Children.toArray(children).map((child, index) => (
        <View key={isValidElement(child) ? child.key : index} data-card-slot="true"
          style={index ? { borderTopWidth: 1, borderTopColor: theme.colors.border } : undefined}>{child}</View>
      ))}
    </View>
  );
}
export function SettingsSection({ title, info, trailing, children, testID }) {
  const theme = useContext(ThemeContext);
  return (
    <View testID={testID} data-settings-section="true" style={{ marginBottom: 24 }}>
      <View style={{ alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', marginBottom: 12, marginLeft: 4 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{title}</Text>
        {info != null ? <Text data-section-info="true" style={{ color: theme.colors.foregroundMuted, fontSize: 12, maxWidth: 280 }}>{info}</Text> : null}
        {trailing != null ? <View style={{ height: 0, justifyContent: 'center', flexShrink: 1 }}>{trailing}</View> : null}
      </View>
      {children}
    </View>
  );
}
export const SettingsGroup = SettingsSection;

export function SettingsRow({ label, hint, error, children, testID, leading, controlLayout, errorTestID }) {
  const theme = useContext(ThemeContext);
  const compact = useContext(CompactContext);
  const hinted = Boolean(hint || error);
  return (
    <View testID={testID} data-row-label={label} style={{
      flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
      paddingVertical: 16, paddingHorizontal: 16, minHeight: compact ? 58 : 52,
      flexWrap: 'wrap', columnGap: 12, rowGap: 12,
    }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, flexGrow: 999, flexShrink: 1, minWidth: 0, flexBasis: hinted ? 120 : 100 }}>
        {leading ? <View style={{ flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>{leading}</View> : null}
        <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          {label ? <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{label}</Text> : null}
          {hint ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginTop: 4 }}>{hint}</Text> : null}
          {error ? <Text accessibilityRole="alert" testID={errorTestID} style={{ color: theme.colors.statusDanger, fontSize: 12, marginTop: 4 }}>{error}</Text> : null}
        </View>
      </View>
      {children ? (
        <View style={controlLayout === 'fill'
          ? { flexGrow: 1, flexShrink: 1, flexBasis: 240, minWidth: 0, maxWidth: '100%' }
          : { flexGrow: 0, flexShrink: 1, minWidth: 0, maxWidth: '100%' }}>{children}</View>
      ) : null}
    </View>
  );
}

function HostButton({ children, onPress, disabled }) {
  const theme = useContext(ThemeContext);
  const compact = useContext(CompactContext);
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled} onPress={onPress} style={{
        flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
        borderRadius: 9999, borderWidth: 1, borderColor: theme.colors.borderAccent,
        backgroundColor: 'transparent', minHeight: 32, paddingHorizontal: compact ? 24 : 16,
        opacity: disabled ? 0.5 : 1,
      }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: '500' }}>{children}</Text>
    </Pressable>
  );
}
export function SettingsAction({ actionLabel, onPress, disabled, ...row }) {
  return <SettingsRow {...row}><HostButton onPress={onPress} disabled={disabled}>{actionLabel}</HostButton></SettingsRow>;
}
export function SettingsSwitch({ value, onValueChange, disabled, ...row }) {
  const theme = useContext(ThemeContext);
  return (
    <SettingsRow {...row}>
      <Pressable accessibilityRole="switch" accessibilityLabel={row.label}
        accessibilityState={{ checked: Boolean(value), disabled: Boolean(disabled) }}
        disabled={disabled} onPress={() => onValueChange(!value)} style={{
          width: 34, height: 20, borderRadius: 9999, flexShrink: 0,
          backgroundColor: value ? theme.colors.accent : theme.colors.surface3,
          alignItems: value ? 'flex-end' : 'flex-start', justifyContent: 'center',
          opacity: disabled ? 0.5 : 1, padding: 2,
        }}>
        <View style={{ width: 16, height: 16, borderRadius: 9999, backgroundColor: '#ffffff' }} />
      </Pressable>
    </SettingsRow>
  );
}
export function SettingsSelect({ value, options, onValueChange, disabled, ...row }) {
  const theme = useContext(ThemeContext);
  const [open, setOpen] = useState(false);
  const selectedLabel = options.find((option) => option.value === value)?.label ?? value;
  return (
    <SettingsRow {...row}>
      <View style={{ alignItems: 'flex-end' }}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${row.label}: ${selectedLabel}`}
          accessibilityState={{ disabled: Boolean(disabled), expanded: open }} disabled={disabled}
          onPress={() => setOpen((old) => !old)} style={{
            flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 32,
            paddingHorizontal: 12, borderRadius: 9999, borderWidth: 1,
            borderColor: theme.colors.borderAccent, opacity: disabled ? 0.5 : 1,
          }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 14 }}>{selectedLabel}</Text>
        </Pressable>
        {open && !disabled ? (
          <View style={{ borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0, borderRadius: 8, marginTop: 4 }}>
            {options.map((option) => (
              <Pressable key={option.value} accessibilityRole="menuitem" accessibilityLabel={option.label}
                onPress={() => { setOpen(false); onValueChange(option.value); }} style={{
                  paddingHorizontal: 12, paddingVertical: 8,
                  backgroundColor: option.value === value ? theme.colors.surface2 : 'transparent',
                }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{option.label}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
    </SettingsRow>
  );
}
export const SettingsInput = forwardRef(function SettingsInput({ initialValue, onChangeText, placeholder, disabled, secureTextEntry, ...row }, ref) {
  const theme = useContext(ThemeContext);
  React.useImperativeHandle(ref, () => ({ focus() {}, blur() {}, getText: () => '', replaceText() {} }), []);
  return (
    <SettingsRow {...row} controlLayout="fill">
      <input type={secureTextEntry ? 'password' : 'text'} aria-label={row.label} data-settings-input={row.label}
        defaultValue={initialValue ?? ''} placeholder={placeholder} disabled={Boolean(disabled)}
        onChange={(event) => onChangeText(event.target.value)}
        style={{
          boxSizing: 'border-box', width: '100%', minHeight: 32, paddingHorizontal: 12,
          borderRadius: 8, borderWidth: 1, borderColor: row.error ? theme.colors.statusDanger : theme.colors.border,
          backgroundColor: theme.colors.surface0, color: theme.colors.foreground, fontSize: 14,
          opacity: disabled ? 0.5 : 1, font: 'inherit',
        }} />
    </SettingsRow>
  );
});
export function Icon({ name, size = 16, color }) {
  return <span data-icon={name} style={{ display: 'inline-block', width: size, height: size, flexShrink: 0, boxSizing: 'border-box', border: `1px solid ${color ?? 'currentColor'}`, borderRadius: 2 }} />;
}
// The real host hands out ONE stable ToastApi / Paseo client instance; a fresh
// object per render would retrigger the screen's [load, paseo] effects forever.
const toastApi = {
  show(message, options) { window.__toastShows.push({ message, variant: options?.variant ?? 'default' }); },
  error(message) { window.__toastErrors.push(message); },
};
export function useToast() {
  return toastApi;
}
export async function copyText(text) { window.__copied = text; }

// ---------------------------------------------------------------------------
// Modal / Modal.Content — faithful 0.22.1 desktop card + host-owned scrolling
// ---------------------------------------------------------------------------
export function Modal({ title, open, onOpenChange, children }) {
  const theme = useContext(ThemeContext);
  if (!open) return null;
  return createPortal(
    <div data-modal-overlay="true" style={{
      position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.55)',
      display: 'flex', justifyContent: 'center', alignItems: 'center', padding: 24, zIndex: 1000,
    }}>
      <div role="dialog" aria-modal="true" aria-label={title} data-modal-card="true" style={{
        overflow: 'hidden', width: '100%', maxWidth: 520, maxHeight: '85%', flexShrink: 1,
        minHeight: 0, backgroundColor: theme.colors.surface0, borderRadius: 12,
        borderWidth: 1, borderStyle: 'solid', borderColor: theme.colors.borderAccent,
        display: 'flex', flexDirection: 'column', boxSizing: 'border-box',
      }}>
        <div style={{ borderBottomWidth: 1, borderBottomStyle: 'solid', borderBottomColor: theme.colors.border, flexShrink: 0 }}>
          <div style={{ minHeight: 64, paddingHorizontal: 24, paddingVertical: 16, display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8, boxSizing: 'border-box' }}>
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 14, fontWeight: '500', color: theme.colors.foreground }}>{title}</span>
            </div>
            <Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={() => onOpenChange(false)}
              style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center', borderRadius: 8 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 16 }}>✕</Text>
            </Pressable>
          </div>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
Modal.Content = function ModalContent({ children, style, contentContainerStyle, scrollable = true }) {
  if (!scrollable) {
    return (
      <View style={{ flexShrink: 1, minHeight: 0, ...toCss(style) }}>
        <View style={{ padding: 24, gap: 16, flexShrink: 1, minHeight: 0, ...toCss(contentContainerStyle) }}>{children}</View>
      </View>
    );
  }
  return (
    <div data-modal-scroll-container="true" style={{
      flexGrow: 1, flexShrink: 1, minHeight: 0, position: 'relative',
      display: 'flex', flexDirection: 'column', boxSizing: 'border-box', ...toCss(style),
    }}>
      <ScrollView style={{ flexShrink: 1, minHeight: 0 }} contentContainerStyle={{ flexGrow: 1 }}>
        <View style={{ padding: 24, gap: 16, flexGrow: 1, ...toCss(contentContainerStyle) }}>{children}</View>
      </ScrollView>
    </div>
  );
};

// ---------------------------------------------------------------------------
// PageLayout shell — faithful 0.22.1 settings-detail container (module 2033)
// ---------------------------------------------------------------------------
export function PageLayout({ title, testID, children, width = 'default' }) {
  const theme = useContext(ThemeContext);
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View data-page-header="true" style={{ height: 48, flexShrink: 0, justifyContent: 'center', paddingHorizontal: 16, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: '500' }}>{title}</Text>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 0 }} testID={testID}>
        <View style={{ padding: 16, paddingTop: 24, width: '100%', maxWidth: width === 'wide' ? 1080 : 720, alignSelf: 'center' }}>
          {children}
        </View>
      </ScrollView>
    </View>
  );
}

// ---------------------------------------------------------------------------
// fixture state + faithful operation-manager RPC double
// ---------------------------------------------------------------------------
const HARD_CATEGORIES = new Set(['ephemeralOrphans', 'uncleanedNativeResiduals']);
export const controls = window.fixture = {
  items: [],
  hardTargetsByCategory: { ephemeralOrphans: ['shell-1', 'shell-2'], uncleanedNativeResiduals: ['res-1'] },
  auditLog: [],
  /** Count of RPC-driven data mutations (dry-run must never bump it). */
  dataVersion: 0,
  listCalls: 0,
  listOptions: null,
  opSeq: 0,
  operations: new Map(),
  tasks: new Map(),
  observers: new Set(),
  rpcCalls: [],
  auditWarnings: [],
  // 229-5 residual ledger double (contract-faithful): every entry is listed by
  // the audit, previewed with its ref, confirmed ONLY by recordId+generation,
  // and re-checked read-only through archived-cleanup.residual.recheck.
  useLedger: false,
  ledger: [],
  confirmCalls: [],
  recheckCalls: [],
  recheckPlan: [],
  recheckDelayMs: 0,
  recheckFailuresRemaining: 0,
  cleanupOutcomes: {},
  // R137 r2 / R137-3: controlled recovery subscription double.
  recoveryObservers: new Set(),
  recoverySubscribes: 0,
  recoveryUnsubscribes: 0,
  auditFixture: {
    orphanWorkspaceAgents: [{ agentId: 'orphan-1', provider: 'codex', title: null, workspaceId: 'ws-archived', reason: 'workspace_archived' }],
    crossHostOrphanChildren: [],
    ephemeralOrphans: [
      { provider: 'antigravity', nativeSessionId: 'shell-1', reason: 'brain_orphan', detail: null },
      { provider: 'antigravity', nativeSessionId: 'shell-2', reason: 'jetbox_tmp_orphan', detail: null },
    ],
    uncleanedNativeResiduals: [{ agentId: 'res-1', provider: 'claude', nativeSessionId: 'native-res-1', detectedAt: '2026-12-20T00:00:00.000Z', lastError: null }],
  },
};
window.__toastShows = [];
window.__toastErrors = [];
window.__copied = null;

function bump() { controls.dataVersion += 1; }
function makeReceipt(overrides) {
  return {
    targetId: 'agent-1',
    status: 'deleted',
    providerDeleted: false,
    paseoDeleted: false,
    nativeClean: false,
    error: null,
    ...overrides,
  };
}
function ledgerView(entry) {
  return {
    agentId: entry.agentId,
    provider: entry.provider ?? 'claude',
    nativeSessionId: entry.nativeSessionId ?? `native-${entry.agentId}`,
    detectedAt: entry.detectedAt ?? '2026-12-20T00:00:00.000Z',
    lastError: entry.lastError ?? null,
    ref: { ...entry.ref },
    state: entry.state ?? 'pending',
    reason: entry.reason ?? null,
    residueLocations: entry.residueLocations ?? [],
  };
}
function targetsFor(input) {
  const category = input.categories[0];
  return HARD_CATEGORIES.has(category) ? [...(controls.hardTargetsByCategory[category] ?? [])] : ['orphan-1'];
}
function buildAuditReport() {
  const f = controls.auditFixture;
  const ledgerResiduals = controls.useLedger ? controls.ledger.map(ledgerView) : null;
  return {
    generatedAt: new Date().toISOString(),
    counts: {
      orphanWorkspaceAgents: f.orphanWorkspaceAgents.length,
      crossHostOrphanChildren: f.crossHostOrphanChildren.length,
      ephemeralOrphans: controls.hardTargetsByCategory.ephemeralOrphans.length,
      uncleanedNativeResiduals: ledgerResiduals
        ? ledgerResiduals.length
        : controls.hardTargetsByCategory.uncleanedNativeResiduals.length,
    },
    orphanWorkspaceAgents: f.orphanWorkspaceAgents,
    crossHostOrphanChildren: f.crossHostOrphanChildren,
    ephemeralOrphans: f.ephemeralOrphans.filter((item) => controls.hardTargetsByCategory.ephemeralOrphans.includes(item.nativeSessionId)),
    uncleanedNativeResiduals: ledgerResiduals
      ?? f.uncleanedNativeResiduals.filter((item) => controls.hardTargetsByCategory.uncleanedNativeResiduals.includes(item.agentId)),
    warnings: controls.auditWarnings,
  };
}
function repairReportFor(input) {
  const category = input.categories[0];
  const dryRun = input.dryRun ?? true;
  if (category === 'uncleanedNativeResiduals' && controls.useLedger) {
    if (dryRun) {
      return {
        dryRun: true,
        results: controls.ledger.map((entry) => {
          const state = entry.state ?? 'pending';
          if (state === 'pending') {
            return { category, targetId: entry.agentId, action: '清理原生残留（只读核实后执行）', status: 'planned', error: null, ref: { ...entry.ref }, state };
          }
          return {
            category, targetId: entry.agentId, action: '清理原生残留（只读核实后执行）', status: 'skipped',
            error: '需先重新检查或等待清理完成', ref: { ...entry.ref }, state,
            reason: entry.reason ?? undefined, residues: entry.residueLocations ?? [],
          };
        }),
      };
    }
    controls.confirmCalls.push({
      targets: [...(input.confirmTargetIds ?? [])],
      refs: structuredClone(input.confirmResidualRefs ?? []),
      legacyGenerations: input.confirmResidualGenerations,
    });
    const results = (input.confirmResidualRefs ?? []).map((ref) => {
      const index = controls.ledger.findIndex((entry) => entry.ref.recordId === ref.recordId);
      const entry = index >= 0 ? controls.ledger[index] : null;
      let receipt;
      if (!entry || entry.ref.generation !== ref.generation) {
        receipt = makeReceipt({ targetId: ref.recordId, ref, status: 'skipped', reason: 'not_found', error: '记录已不存在或已被处理' });
      } else if ((entry.state ?? 'pending') === 'purging') {
        receipt = makeReceipt({ targetId: entry.agentId, ref: entry.ref, status: 'skipped', reason: 'purging', error: '记录正在清理中' });
      } else if ((entry.state ?? 'pending') === 'needs_attention') {
        receipt = makeReceipt({ targetId: entry.agentId, ref: entry.ref, status: 'needs_attention', error: entry.reason ?? '需先重新检查', reason: entry.reason ?? undefined, residues: entry.residueLocations ?? [] });
      } else {
        controls.ledger.splice(index, 1);
        controls.auditLog.push({ kind: 'repair', category, targetId: entry.agentId, ref: { ...entry.ref }, at: new Date().toISOString() });
        bump();
        receipt = makeReceipt({
          targetId: entry.agentId, ref: entry.ref, status: 'deleted', providerDeleted: true, nativeClean: true,
          ...(entry.notice ? { notice: structuredClone(entry.notice) } : {}),
        });
      }
      const legacyStatus = receipt.status === 'deleted' || receipt.status === 'verified_absent' ? 'repaired' : receipt.status === 'failed' ? 'failed' : 'skipped';
      return {
        category, targetId: entry?.agentId ?? ref.recordId, action: '清理原生残留（只读核实后执行）',
        status: legacyStatus, error: receipt.error, receipt,
      };
    });
    return { dryRun: false, results };
  }
  const targets = targetsFor(input);
  if (HARD_CATEGORIES.has(category)) {
    if (dryRun) {
      return { dryRun: true, results: targets.map((targetId) => ({ category, targetId, action: 'delete', status: 'planned', error: null })) };
    }
    const confirmed = input.confirmTargetIds ?? [];
    const results = targets.map((targetId) => {
      const isConfirmed = confirmed.includes(targetId);
      if (isConfirmed) {
        controls.hardTargetsByCategory[category] = controls.hardTargetsByCategory[category].filter((id) => id !== targetId);
        controls.auditLog.push({ kind: 'repair', category, targetId, at: new Date().toISOString() });
        bump();
      }
      return { category, targetId, action: 'delete', status: isConfirmed ? 'repaired' : 'skipped', error: isConfirmed ? null : 'Not in confirmTargetIds; skipped' };
    });
    return { dryRun: false, results };
  }
  if (!dryRun) { controls.auditLog.push({ kind: 'repair', category, targetId: 'orphan-1', at: new Date().toISOString() }); bump(); }
  return { dryRun, results: [{ category, targetId: 'orphan-1', action: '归档所属工作区已归档或缺失的会话', status: dryRun ? 'planned' : 'repaired', error: null }] };
}
function cleanupResultFor(agentId) {
  const index = controls.items.findIndex((item) => item.agentId === agentId);
  if (index < 0) {
    return {
      agentId, status: 'not_found', providerDeleted: false, paseoDeleted: false, error: null, provider: null, nativeSessionId: null,
      receipt: makeReceipt({ targetId: agentId, status: 'skipped', reason: 'not_found', error: '记录已不存在或已被处理' }),
    };
  }
  const outcome = controls.cleanupOutcomes[agentId];
  if (outcome?.kind === 'needs_attention') {
    // The Paseo record stays; the native side is blocked and reported truthfully.
    return {
      agentId, status: 'provider_failed', providerDeleted: false, paseoDeleted: false, error: outcome.error,
      provider: controls.items[index].provider, nativeSessionId: `native-${agentId}`,
      receipt: makeReceipt({
        targetId: agentId, status: 'needs_attention', error: outcome.error, reason: outcome.error,
        residues: structuredClone(outcome.residues ?? []),
      }),
    };
  }
  if (outcome?.kind === 'partial_cancelled' || outcome?.kind === 'partial_refused' || outcome?.kind === 'partial_failed') {
    // R137 / ASC-1: native data was permanently deleted, but the Paseo-side
    // finish was cancelled / refused by the live re-check / failed. The Paseo
    // record stays in the list and every surface must state the partial fact.
    const item = controls.items[index];
    const partial = outcome.kind === 'partial_cancelled'
      ? { receiptStatus: 'cancelled', reason: 'cancelled', legacyStatus: 'provider_failed', error: null }
      : outcome.kind === 'partial_refused'
        ? { receiptStatus: 'skipped', reason: 'not_archived', legacyStatus: 'not_archived', error: '目标已不再归档' }
        : { receiptStatus: 'failed', reason: undefined, legacyStatus: 'paseo_failed', error: '删除 Paseo 记录失败: daemon denied' };
    controls.auditLog.push({
      kind: 'cleanup', agentId, provider: item.provider, at: new Date().toISOString(),
      providerDeleted: true, paseoDeleted: false, partialDeletion: true, verdict: partial.receiptStatus,
    });
    bump();
    return {
      agentId, status: partial.legacyStatus, providerDeleted: true, paseoDeleted: false,
      partialDeletion: true, error: partial.error, provider: item.provider, nativeSessionId: `native-${agentId}`,
      receipt: makeReceipt({
        targetId: agentId, status: partial.receiptStatus, reason: partial.reason,
        providerDeleted: true, paseoDeleted: false, nativeClean: true, partialDeletion: true, error: partial.error,
      }),
    };
  }
  const [item] = controls.items.splice(index, 1);
  controls.auditLog.push({ kind: 'cleanup', agentId, provider: item.provider, at: new Date().toISOString() });
  bump();
  return {
    agentId, status: 'deleted', providerDeleted: true, paseoDeleted: true, error: null, provider: item.provider, nativeSessionId: `native-${agentId}`,
    receipt: makeReceipt({
      targetId: agentId, status: 'deleted', providerDeleted: true, paseoDeleted: true, nativeClean: true,
      ...(outcome?.kind === 'deleted_with_notice' ? { notice: structuredClone(outcome.notice) } : {}),
    }),
  };
}
function newSnapshot(input, status) {
  controls.opSeq += 1;
  const kind = input.kind;
  return {
    id: `op-${controls.opSeq}`, kind, status,
    startedAt: new Date().toISOString(), finishedAt: status === 'running' ? null : new Date().toISOString(),
    cancelRequested: false,
    progress: { phase: status === 'running' ? 'scanning' : 'finalizing', processed: 0, total: kind === 'cleanup' ? input.agentIds.length : kind === 'repair' ? targetsFor(input).length : 1, succeeded: 0, skipped: 0, failed: 0, detail: null },
    error: null,
    ...(kind === 'repair' ? { categories: input.categories, dryRun: input.dryRun ?? true } : {}),
    auditReport: null, repairReport: null, cleanupResults: null,
    agentIds: kind === 'cleanup' ? [...input.agentIds] : null,
  };
}
function finalizeTask(task, status) {
  if (task.timer) { clearTimeout(task.timer); task.timer = null; }
  const snapshot = task.snapshot;
  snapshot.status = status;
  snapshot.finishedAt = new Date().toISOString();
  snapshot.progress.phase = 'finalizing';
  if (snapshot.kind === 'audit') snapshot.auditReport = buildAuditReport();
  if (snapshot.kind === 'repair') snapshot.repairReport = repairReportFor(task.input);
  if (snapshot.kind === 'cleanup') snapshot.cleanupResults = task.results;
  controls.operations.set(snapshot.id, snapshot);
  controls.tasks.delete(snapshot.id);
}
function stepTask(task) {
  const snapshot = task.snapshot;
  if (snapshot.cancelRequested) { finalizeTask(task, 'cancelled'); return; }
  if (snapshot.kind === 'cleanup') {
    const agentId = task.input.agentIds[task.cursor];
    task.cursor += 1;
    const result = cleanupResultFor(agentId);
    task.results.push(result);
    snapshot.progress.processed = task.cursor;
    if (result.status === 'deleted') snapshot.progress.succeeded += 1;
    else snapshot.progress.skipped += 1;
    if (task.cursor >= task.input.agentIds.length) { finalizeTask(task, 'completed'); return; }
  } else {
    snapshot.progress.processed = snapshot.progress.total;
    finalizeTask(task, 'completed');
    return;
  }
  snapshot.progress.phase = 'running';
  task.timer = setTimeout(() => stepTask(task), task.stepMs);
}
function validateStart(input) {
  if (input.kind === 'repair') {
    const irreversible = input.categories.some((category) => HARD_CATEGORIES.has(category));
    if (input.dryRun === false && irreversible && (!input.confirmTargetIds || input.confirmTargetIds.length === 0)) {
      throw new Error('Hard delete requires a dry-run preview and a non-empty confirmTargetIds confirmation');
    }
    if (input.dryRun === false && input.categories.includes('uncleanedNativeResiduals') && (!input.confirmResidualRefs || input.confirmResidualRefs.length === 0)) {
      throw new Error('Residual cleanup requires confirmResidualRefs ({recordId, generation}) from a fresh dry-run preview; refresh and preview again');
    }
  }
  if (input.kind === 'cleanup' && (!input.agentIds || input.agentIds.length === 0)) {
    throw new Error('cleanup requires at least one agentId');
  }
}
async function hostRpc(contract, input) {
  controls.rpcCalls.push({ name: contract.name, input });
  if (contract.name === 'archived-cleanup.list') {
    controls.listCalls += 1;
    return { items: structuredClone(controls.items) };
  }
  if (contract.name === 'archived-cleanup.op.start') {
    validateStart(input);
    const snapshot = newSnapshot(input, controls.opStepMs > 0 ? 'running' : 'completed');
    controls.operations.set(snapshot.id, snapshot);
    if (snapshot.status === 'running') {
      const task = { snapshot, input, stepMs: controls.opStepMs, cursor: 0, results: [], timer: null };
      controls.tasks.set(snapshot.id, task);
      task.timer = setTimeout(() => stepTask(task), task.stepMs);
    } else {
      const task = { snapshot, input, cursor: 0, results: [], timer: null };
      if (input.kind === 'cleanup') task.results = input.agentIds.map(cleanupResultFor);
      finalizeTask(task, 'completed');
    }
    return { operation: structuredClone(snapshot) };
  }
  if (contract.name === 'archived-cleanup.op.status') {
    if (input?.operationId) {
      const found = controls.operations.get(input.operationId);
      return { operation: found ? structuredClone(found) : null };
    }
    const latest = [...controls.operations.values()].at(-1) ?? null;
    return { operation: latest ? structuredClone(latest) : null };
  }
  if (contract.name === 'archived-cleanup.op.cancel') {
    const snapshot = controls.operations.get(input.operationId);
    if (snapshot && snapshot.status === 'running') snapshot.cancelRequested = true;
    return { operation: snapshot ? structuredClone(snapshot) : null };
  }
  if (contract.name === 'archived-cleanup.residual.recheck') {
    controls.recheckCalls.push(structuredClone(input));
    if (controls.recheckDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, controls.recheckDelayMs));
    if (controls.recheckFailuresRemaining > 0) {
      controls.recheckFailuresRemaining -= 1;
      throw new Error('relay down');
    }
    const index = controls.ledger.findIndex((entry) => entry.ref.recordId === input.recordId);
    const entry = index >= 0 ? controls.ledger[index] : null;
    if (!entry || entry.ref.generation !== input.generation) {
      return { receipt: makeReceipt({ targetId: input.recordId, ref: { ...input }, status: 'skipped', reason: 'not_found', error: '记录不存在或代次不匹配' }) };
    }
    if ((entry.state ?? 'pending') !== 'needs_attention') {
      return { receipt: makeReceipt({ targetId: entry.agentId, ref: { ...entry.ref }, status: 'skipped', reason: 'not_needs_attention', error: '只有需处理的记录才可重新检查' }) };
    }
    const plan = controls.recheckPlan.length > 0 ? controls.recheckPlan.shift() : 'stay';
    if (plan === 'verified_absent') {
      controls.ledger.splice(index, 1);
      bump();
      controls.auditLog.push({ kind: 'recheck', targetId: entry.agentId, ref: { ...entry.ref }, at: new Date().toISOString() });
      return { receipt: makeReceipt({ targetId: entry.agentId, ref: { ...entry.ref }, status: 'verified_absent', nativeClean: true, ...(entry.notice ? { notice: structuredClone(entry.notice) } : {}) }) };
    }
    if (plan === 'reopen_present') {
      entry.state = 'pending';
      entry.reason = null;
      entry.lastError = null;
      bump();
      controls.auditLog.push({ kind: 'recheck', targetId: entry.agentId, ref: { ...entry.ref }, at: new Date().toISOString() });
      return { receipt: makeReceipt({ targetId: entry.agentId, ref: { ...entry.ref }, status: 'reopened', reason: 'residue_present', error: null, residues: structuredClone(entry.residueLocations ?? []) }) };
    }
    if (plan === 'stay_updated') {
      entry.reason = '仍然无法读取状态数据库：文件被占用';
      entry.residueLocations = [{ category: 'codex.state_db', location: 'state_5.sqlite' }];
      bump();
      return { receipt: makeReceipt({ targetId: entry.agentId, ref: { ...entry.ref }, status: 'needs_attention', error: entry.reason, reason: entry.reason, residues: structuredClone(entry.residueLocations) }) };
    }
    return { receipt: makeReceipt({ targetId: entry.agentId, ref: { ...entry.ref }, status: 'needs_attention', error: entry.reason ?? '仍需处理', reason: entry.reason ?? undefined, residues: structuredClone(entry.residueLocations ?? []) }) };
  }
  throw new Error(`unexpected rpc: ${contract.name}`);
}

// ---------------------------------------------------------------------------
// @getpaseo/plugin/client doubles
// ---------------------------------------------------------------------------
export function useRpc(contract) {
  return React.useCallback((input) => hostRpc(contract, input ?? {}), [contract.name]);
}
const subscription = {
  release: async () => { controls.observers.clear(); },
  subscribe(observer) { controls.observers.add(observer); },
};
const paseoApi = {
  agents: {
    async list(options) {
      controls.listOptions = options ?? null;
      return {
        entries: controls.items.map((item) => ({ agent: { id: item.agentId, archivedAt: item.archivedAt } })),
        subscription,
      };
    },
  },
};
export function usePaseo() {
  return paseoApi;
}
/**
 * R137 r2 / R137-3: faithful `useSubscription` double for the recovery signal.
 * Registers only while the component is mounted and removes the listener in
 * the effect cleanup (unmount), so the real browser gate can prove both
 * same-screen late refresh and complete release accounting.
 */
export function useSubscription(contract, _input, onEvent) {
  const latest = React.useRef(onEvent);
  latest.current = onEvent;
  React.useEffect(() => {
    if (contract.name !== 'archived-cleanup.op.recovery') return undefined;
    const listener = (event) => latest.current(event);
    controls.recoveryObservers.add(listener);
    controls.recoverySubscribes += 1;
    return () => {
      controls.recoveryObservers.delete(listener);
      controls.recoveryUnsubscribes += 1;
    };
  }, [contract.name]);
  return { status: 'live' };
}
controls.emitUpdate = (message) => { for (const observer of [...controls.observers]) observer.update?.(message); };
controls.emitRecovery = (event) => { for (const observer of [...controls.recoveryObservers]) observer(event); };
controls.emitSnapshot = () => {
  const snapshot = { entries: controls.items.map((item) => ({ agent: { id: item.agentId, archivedAt: item.archivedAt } })) };
  for (const observer of [...controls.observers]) observer.snapshot?.(snapshot);
};
controls.reset = () => {
  for (const task of controls.tasks.values()) if (task.timer) clearTimeout(task.timer);
  controls.tasks.clear();
  controls.operations.clear();
  controls.items = [];
  controls.auditLog = [];
  controls.dataVersion = 0;
  controls.listCalls = 0;
  controls.opSeq = 0;
  controls.rpcCalls = [];
  controls.observers.clear();
  controls.hardTargetsByCategory = { ephemeralOrphans: ['shell-1', 'shell-2'], uncleanedNativeResiduals: ['res-1'] };
  controls.useLedger = false;
  controls.ledger = [];
  controls.confirmCalls = [];
  controls.recheckCalls = [];
  controls.recheckPlan = [];
  controls.recheckDelayMs = 0;
  controls.recheckFailuresRemaining = 0;
  controls.cleanupOutcomes = {};
  controls.recoveryObservers.clear();
  controls.recoverySubscribes = 0;
  controls.recoveryUnsubscribes = 0;
  controls.opStepMs = 0;
  window.__toastShows.length = 0;
  window.__toastErrors.length = 0;
};
controls.seedItems = (count, prefix = 'a') => {
  controls.items = Array.from({ length: count }, (_, index) => ({
    agentId: `${prefix}${index + 1}`, provider: 'codex', title: `归档会话 ${prefix}${index + 1}`,
    cwd: 'E:\\workspace\\demo', archivedAt: '2026-12-20T00:00:00.000Z',
  }));
};
/** Store a RUNNING background task the mount probe / poller will adopt. */
controls.seedRunning = (input, { stepMs = 300, processed = 0 } = {}) => {
  const snapshot = newSnapshot(input, 'running');
  snapshot.progress.phase = 'running';
  snapshot.progress.processed = processed;
  controls.operations.set(snapshot.id, snapshot);
  const task = { snapshot, input, stepMs, cursor: processed, results: [], timer: null };
  if (input.kind === 'cleanup') {
    for (let i = 0; i < processed; i += 1) task.results.push(cleanupResultFor(input.agentIds[i]));
  }
  controls.tasks.set(snapshot.id, task);
  task.timer = setTimeout(() => stepTask(task), stepMs);
  return snapshot;
};
