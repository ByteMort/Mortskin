// Field and class names in .bin files are stored as FNV-1a hashes.
export function fnv(text) {
  let hash = 0x811c9dc5;
  for (const char of text.toLowerCase()) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  return hash;
}

/** Wwise names its events with FNV-1: the same constants, but multiplied before the byte is added. */
export function fnv1(text) {
  let hash = 0x811c9dc5;
  for (const char of text.toLowerCase()) hash = (Math.imul(hash, 0x01000193) ^ char.charCodeAt(0)) >>> 0;
  return hash;
}

export const F = Object.fromEntries([
  'SkinCharacterDataProperties', 'StaticMaterialDef', 'AnimationGraphData', 'AtomicClipData', 'championSkinName',
  'skinMeshProperties', 'skeleton', 'simpleSkin', 'texture', 'material', 'materialOverride', 'submesh',
  'initialSubmeshToHide', 'skinAnimationProperties', 'samplerValues', 'textureName', 'texturePath', 'mClipDataMap',
  'mAnimationResourceData', 'mAnimationFilePath', 'healthBarData', 'iconCircle', 'iconSquare', 'mResourceResolver',
  'skinAudioProperties', 'particleOverride_DeathParticle', 'metaDataTags', 'skinClassification', 'attributeFlags',
  'emoteLoadout', 'emoteBuffbone', 'loadscreen', 'loadscreenVintage', 'idleParticlesEffects', 'armorMaterial',
  'defaultAnimations', 'themeMusic', 'iconAvatar', 'skinUpgradeData', 'extraCharacterPreloads', 'VfxSystemDefinitionData',
  'ResourceResolver', 'CharacterRecord', 'SpellObject',
].map((name) => [name, fnv(name)]));

const NAMES = new Map(Object.entries(F).map(([name, hash]) => [hash, name]));
/** The known name, otherwise the hash itself. */
export const fieldName = (hash) => NAMES.get(Number(hash)) ?? `0x${Number(hash).toString(16).padStart(8, '0')}`;
