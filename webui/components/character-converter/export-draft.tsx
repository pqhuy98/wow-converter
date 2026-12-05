'use client';

import {
  createContext, type ReactNode, useContext, useEffect, useState,
} from 'react';

import {
  Character, defaultTextureBakingForm, ModelFormat, ModelFormatVersion, Optimization, RefSchema,
} from '@/lib/models/export-character.model';

import { useServerConfig } from '../server-config';

export const defaultAttachmentURL = 'https://www.wowhead.com/classic/item=231885/frostmourne';

const defaultCharacter = {
  base: { type: 'wowhead', value: 'https://www.wowhead.com/wotlk/npc=36597/the-lich-king' },
  size: 'hero',
  attackTag: 'Auto',
  inGameMovespeed: 270,
  attachItems: {
    1: {
      path: { type: 'wowhead', value: defaultAttachmentURL },
    },
  },
  portraitCameraSequenceName: 'Stand',
} as const;

const ExportDraftContext = createContext<ReturnType<typeof useDraftState> | null>(null);

export function ExportDraftProvider({ children }: { children: ReactNode }) {
  const draft = useDraftState();
  return <ExportDraftContext.Provider value={draft}>{children}</ExportDraftContext.Provider>;
}

export function useExportDraft() {
  const draft = useContext(ExportDraftContext);
  if (!draft) throw new Error('ExportDraftProvider is required');
  return draft;
}

function useDraftState() {
  const { isClassic } = useServerConfig();
  const [character, setCharacter] = useState<Character>(defaultCharacter);
  const [outputFileName, setOutputFileName] = useState(() => guessOutputFile(defaultCharacter.base) ?? '');
  const changeBase = (base: RefSchema) => {
    const previousBase = character.base;
    if (previousBase.type === base.type && previousBase.value === base.value) return;
    const enteredDressingRoom = previousBase.type === 'wowhead' && base.type === 'wowhead'
      && !previousBase.value.includes('dressing-room') && base.value.includes('dressing-room');
    setCharacter((previous) => ({ ...previous, base, attachItems: enteredDressingRoom ? {} : previous.attachItems }));
    const guessed = guessOutputFile(base);
    if (enteredDressingRoom || guessed) setOutputFileName(guessed ?? '');
  };

  const [format, setFormat] = useState<ModelFormat>('mdx');
  const [formatVersion, setFormatVersion] = useState<ModelFormatVersion>('1000');
  const [optimization, setOptimization] = useState<Optimization>({
    freezeHead: true,
    sortSequences: true,
    allMaterialsUnshaded: false,
    removeUnusedVertices: true,
    removeUnusedNodes: true,
    removeUnusedMaterialsTextures: true,
    maxTextureSize: isClassic ? '512' : undefined,
  });
  const [textureBaking, setTextureBaking] = useState(defaultTextureBakingForm);

  useEffect(() => {
    if (isClassic) {
      setOptimization((previous) => (previous.maxTextureSize ? previous : { ...previous, maxTextureSize: '512' }));
    }
  }, [isClassic]);

  return {
    character, setCharacter, changeBase, outputFileName, setOutputFileName, format, setFormat,
    formatVersion, setFormatVersion, optimization, setOptimization, textureBaking, setTextureBaking,
  };
}

function guessOutputFile(ref: RefSchema): string | undefined {
  if (ref.type === 'local') return ref.value.split(/[\\/]/).pop()?.split('.')[0];
  if (ref.type === 'displayID') return `creature-${Number(ref.value)}`;

  // Extract the slug or ID from a Wowhead path such as /wotlk/npc=123/name.
  const parts = ref.value.split('#')[0].split('?')[0].split('/');
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].includes('=')) return (parts[i + 1] || parts[i]).split('=').pop();
  }
  return undefined;
}
