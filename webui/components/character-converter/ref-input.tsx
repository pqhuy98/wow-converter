import { AlertCircle, CheckCircle } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import { RefSchema, RefType } from '@/lib/models/export-character.model';

import { TooltipHelp } from '../common/tooltip-help';
import { getServerConfig, useServerConfig } from '../server-config';

export type RefCategory = 'npc' | 'item' | 'mount'

export function RefInput({
  value,
  onChange,
  label,
  tooltip,
  category,
}: {
  value: RefSchema
  onChange: (ref: RefSchema) => void
  label: string | React.ReactNode
  category: RefCategory
  tooltip?: string | React.ReactNode
}) {
  const { isSharedHosting } = useServerConfig();
  const [currentValues, setCurrentValues] = useState<Record<RefType, RefSchema>>({
    wowhead: value.type === 'wowhead' ? value : { type: 'wowhead', value: '' },
    local: value.type === 'local' ? value : { type: 'local', value: '' },
    displayID: value.type === 'displayID' ? value : { type: 'displayID', value: '' },
  });
  const { type: committedType, value: committedValue } = value;
  useEffect(() => {
    setCurrentValues((previous) => previous[committedType].value === committedValue
      ? previous : { ...previous, [committedType]: { type: committedType, value: committedValue } });
  }, [committedType, committedValue]);

  const [clientValidationResult, setClientValidationResult] = useState<{ ok: boolean, error: string | null } | null>(null);
  const [serverValidationResult, setServerValidationResult] = useState<{ ok: boolean, similarFiles: string[], error: string | null } | null>(null);

  const clientValidation = useCallback((value: RefSchema, fix: boolean) => {
    const error = validateRef(value, category, fix);
    if (fix) {
      setCurrentValues((prev) => ({ ...prev, [value.type]: value }));
      onChange(value);
    }
    if (error) {
      setClientValidationResult({ ok: false, error });
      return false;
    }
    setClientValidationResult({ ok: true, error: null });
    return true;
  }, [category, onChange]);

  const fullValidAndFix = useCallback((input: RefSchema) => {
    const value = { ...input };
    if (!clientValidation(value, true)) return;
    const isEmptyMount = (value.value === '' && category === 'mount');
    if (value.type === 'local' && !isEmptyMount) {
      void fetch(`/api/export/character/check-local-file?localPath=${value.value}`)
        .then((res) => res.json())
        .then((data) => setServerValidationResult(data));
    } else {
      setServerValidationResult({ ok: true, similarFiles: [], error: null });
    }
  }, [category, clientValidation]);

  const localFileNotFound = serverValidationResult && value.type === 'local' && !serverValidationResult.ok;
  const otherSkins = serverValidationResult?.similarFiles.filter((file) => file !== currentValues.local.value) ?? [];
  const hasOtherSkins = serverValidationResult && value.type === 'local'
    && otherSkins.length > 0
    && otherSkins.every((file) => file.startsWith(normalizeLocalModelRef(currentValues.local.value).replaceAll('/', '\\')));

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 w-full">
        <Label className="text-sm font-medium">{label}</Label>
        {tooltip && (
          <TooltipHelp tooltips={tooltip}/>
        )}
      </div>

      <div className="flex gap-2">
        <Select value={value.type} onValueChange={(type: RefType) => {
          fullValidAndFix({ ...currentValues[type], type });
        }}>
          <SelectTrigger className="w-fit">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start" className="w-fit">
            <SelectItem value="wowhead">Wowhead URL</SelectItem>
            {!isSharedHosting ? (
              <SelectItem value="local">Local File</SelectItem>
            ) : null}
            <SelectItem value="displayID">Display ID</SelectItem>
          </SelectContent>
        </Select>

        <div className="flex-grow">
          <Input
            placeholder={
              value.type === 'local'
                ? 'Enter listfile model path (e.g. creature\\foo\\foo)...'
                : value.type === 'wowhead'
                  ? `https://www.wowhead.com/${category === 'mount' ? 'item' : category}=12345/...`
                  : 'Enter Display ID number...'
            }
            value={currentValues[value.type].value}
            onChange={(e) => {
              const newValue = { ...currentValues[value.type], value: e.target.value };
              setCurrentValues((prev) => ({ ...prev, [value.type]: newValue }));
              clientValidation(newValue, false);
            }}
            // detect paste with type prediction
            onPaste={(e) => {
              const pasted = e.clipboardData.getData('text').trim();
              e.preventDefault();
              e.stopPropagation();
              const predicted = predictRefTypeFromText(pasted, category, isSharedHosting);
              const targetType: RefType = predicted ?? value.type;
              const newValue: RefSchema = { type: targetType, value: pasted };
              setCurrentValues((prev) => ({ ...prev, [targetType]: newValue }));
              fullValidAndFix(newValue);
            }}
            onBlur={() => {
              const text = currentValues[value.type].value;
              const predicted = predictRefTypeFromText(text, category, isSharedHosting);
              if (predicted && predicted !== value.type) {
                const newValue: RefSchema = { type: predicted, value: text };
                setCurrentValues((prev) => ({ ...prev, [predicted]: newValue }));
                fullValidAndFix(newValue);
              } else {
                fullValidAndFix(currentValues[value.type]);
              }
            }}
            onFocus={(e) => {
              e.target.select();
            }}
            className={`text-left placeholder:text-muted-foreground/20 ${clientValidationResult && !clientValidationResult.ok ? 'ring-2 ring-destructive' : ''}`}
          />
          {clientValidationResult && clientValidationResult.error && (
            <div className="flex items-center gap-1 mt-1 text-sm text-red-600">
              <AlertCircle className="h-3 w-3" />
              {clientValidationResult.error}
            </div>
          )}

          {localFileNotFound ? (
            <div className="flex items-center gap-1 mt-1 text-sm text-red-600">
              <AlertCircle className="h-3 w-3" />
              Local file not found
            </div>
          ) : null}

          {hasOtherSkins
            ? (<div className="flex flex-col  ">
                <div className={`flex items-center gap-1 mt-1 text-sm ${localFileNotFound ? 'text-red-600' : 'text-green-600'}`}>
                  {!localFileNotFound && <CheckCircle className="h-3 w-3" />}
                  {localFileNotFound ? 'Do you mean:' : 'Other related skins:'}
                </div>
                <ul className="list-disc list-outside text-left mx-auto max-w-md text-sm">
                  {serverValidationResult.similarFiles.filter((file) => file !== currentValues.local.value).map((file) => <li key={file}
                      onClick={() => {
                        const newValue = { ...value, value: file.replaceAll('"', '') };
                        fullValidAndFix(newValue);
                      }}
                      className="text-blue-500 cursor-pointer hover:underline">
                        {file}
                    </li>)}
                </ul>
              </div>)
            : null
          }
        </div>
      </div>
    </div>
  );
}

const wowheadPattern = {
  npc: /^https:\/\/www\.wowhead\.com\/(?:[a-z-]+\/)?(npc=|item=|object=|dressing-room(\?.+)?#)/,
  item: /^https:\/\/www\.wowhead\.com\/(?:[a-z-]+\/)?item=/,
  mount: /^https:\/\/www\.wowhead\.com\/(?:[a-z-]+\/)?(npc=|spell=|item=)/,
};

const invalidMessage = {
  npc: 'Invalid Wowhead URL, must contain either: "/npc=", "/item=", "/object=" or "/dressing-room#"',
  item: 'Invalid Wowhead URL, must contain "/item="',
  mount: 'Invalid Wowhead URL, must contain "/npc=", "/spell=" or "/item="',
};

const predictRefTypeFromText = (
  text: string,
  category: RefCategory,
  isSharedHosting: boolean,
): RefType | null => {
  const trimmed = text.trim();
  if (trimmed === '') return null;

  // Wowhead URL detection (strictly match current validation)
  if (wowheadPattern[category].test(trimmed)) return 'wowhead';

  // Pure numeric -> Display ID
  if (/^\d+$/.test(trimmed)) return 'displayID';

  // Local file heuristics
  const lower = trimmed.toLowerCase();
  const isUrlLike = lower.startsWith('http://') || lower.startsWith('https://');
  const hasPathSeparator = trimmed.includes('\\') || trimmed.includes('/');
  const hasKnownExt = /\.(m2|wmo)$/i.test(trimmed);
  const isWindowsAbsolute = /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
  const isQuoted = trimmed.startsWith('"') || trimmed.endsWith('"');
  const likelyLocal = !isUrlLike && (hasKnownExt || hasPathSeparator || isWindowsAbsolute || isQuoted);

  if (likelyLocal && !isSharedHosting) return 'local';

  return null;
};

export const validateRef = (ref: RefSchema, category: RefCategory, fix: boolean): string | null => {
  if (category === 'mount' && ref.value === '') {
    return null; // allow empty mount
  }

  if (ref.type === 'wowhead') {
    // Allow URLs with expansion prefixes like /wotlk/, /classic/, etc. (only a-z characters)
    if (!wowheadPattern[category].test(ref.value)) {
      return invalidMessage[category];
    }
  }
  if (ref.type === 'local') {
    if (fix) {
      if (ref.value.startsWith('"')) ref.value = ref.value.slice(1);
      if (ref.value.endsWith('"')) ref.value = ref.value.slice(0, -1);
      const serverConfig = getServerConfig();
      if (serverConfig?.exportAssetDir && ref.value.startsWith(serverConfig.exportAssetDir)) {
        ref.value = ref.value.slice(serverConfig.exportAssetDir.length);
      }
      if (ref.value.startsWith('/') || ref.value.startsWith('\\')) ref.value = ref.value.slice(1);
      if (/( )?\[[0-9]+\]/.test(ref.value)) ref.value = ref.value.replace(/( )?\[[0-9]+\]/, '');
      ref.value = normalizeLocalModelRef(ref.value);
      if (ref.value.includes('/')) ref.value = ref.value.replaceAll('/', '\\');
    }
    if (!isLocalRef(ref.value)) {
      return 'Invalid local file path';
    }
  }
  if (ref.type === 'displayID' && (isNaN(Number(ref.value)) || Number(ref.value) <= 0)) {
    return 'Invalid Display ID, must be a number';
  }
  return null;
};

const localRefPattern = /^[a-zA-Z0-9_\-/\\,.]+(\.(m2|wmo))?$/i;

function normalizeLocalModelRef(ref: string): string {
  return ref
    .replace(/\\/g, '/')
    .replace(/\.phys\.(obj|m2)$/i, '')
    .replace(/\.(m2|wmo|obj)$/i, '');
}

export function isLocalRef(val: string) {
  if (!localRefPattern.test(val)) return false;
  // Must not be absolute path
  // Must not contain ".." as a path segment
  if (val.split('/').some((seg) => seg === '..')) return false;
  if (val.split('\\').some((seg) => seg === '..')) return false;
  // Must not start with "/" or "\"
  if (val.startsWith('/') || val.startsWith('\\')) return false;
  // Must not contain null bytes or suspicious chars
  if (val.includes('\0')) return false;
  return true;
}
