import manifest from '../models/manifest.json' with { type: 'json' };
import { ApiError } from './errors.ts';

export function modelVariant(
  value: unknown,
  family: string,
  fallback: string,
): { name: string; type: string } {
  const model = value === undefined ? fallback : value;
  if (typeof model !== 'string')
    throw new ApiError(400, 'model must be a configured model ID.', 'invalid_parameter', 'model');
  const [name, variant, extra] = model.split(':');
  const entry = manifest.models.find((entry) => entry.name === name && entry.crate === family);
  const type = variant ?? entry?.type ?? 'int4';
  if (
    extra !== undefined ||
    !entry?.files.some((file) => file.type === type && ['int4', 'int8'].includes(type))
  ) {
    throw new ApiError(400, 'model must name a configured model variant.', 'invalid_parameter', 'model');
  }
  return { name, type };
}
