import { z } from 'zod';

export const Uuid = z.string().uuid();
export const NonEmpty = z.string().trim().min(1);
/** Registry IDs for characters and locations, e.g. `theo`, `hillside-pasture`. */
export const Slug = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'use lowercase letters, digits, - and _');
export const SceneId = z.string().regex(/^S\d{2}$/, 'scene IDs look like S01');
export const ShotId = z.string().regex(/^S\d{2}_SH\d{2}$/, 'shot IDs look like S01_SH01');
/** A single shot or a range for scene-level usage rows, e.g. `S01_SH01-S01_SH07`. */
export const ShotRef = z
  .string()
  .regex(/^S\d{2}_SH\d{2}(-S\d{2}_SH\d{2})?$/, 'a shot ID or a range like S01_SH01-S01_SH07');
export const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour like #355ea6');
export const IsoDate = z.coerce.date();
