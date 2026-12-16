import { FormatRegistry } from '@sinclair/typebox';

/**
 * Register the string formats our schemas use with TypeBox's `Value` module.
 *
 * This is load-bearing, not tidiness. `Value.Check` returns **false** for any `format` it does
 * not recognise, and TypeBox ships no formats by default. So a schema with
 * `Type.String({ format: 'uuid' })` — which every id in this package uses — fails validation
 * for perfectly valid input until the format is registered.
 *
 * That failure mode is quiet and expensive: the compute worker's `embed` results were being
 * rejected as "schema validation failed" while being entirely correct. Fastify's request
 * validation goes through Ajv and was unaffected, so the two paths disagreed about what a
 * valid UUID is.
 *
 * Registered here, as a side effect of importing the package, so any consumer of
 * `@robbie-brain/contracts` gets consistent behaviour between the HTTP boundary and internal
 * validation.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

if (!FormatRegistry.Has('uuid')) {
  FormatRegistry.Set('uuid', (value) => UUID_RE.test(value));
}

if (!FormatRegistry.Has('date-time')) {
  // Accepts what `Date.parse` accepts and requires the ISO-8601 shape §20.3 specifies,
  // rather than attempting a full RFC 3339 grammar.
  FormatRegistry.Set('date-time', (value) => {
    if (!/^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}/.test(value)) return false;
    return !Number.isNaN(Date.parse(value));
  });
}

if (!FormatRegistry.Has('email')) {
  FormatRegistry.Set('email', (value) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value));
}

if (!FormatRegistry.Has('uri-reference')) {
  // Deliberately permissive: this is used for Problem Details `type`, where over-strict
  // validation would reject legitimate relative references.
  FormatRegistry.Set('uri-reference', (value) => value.length > 0 && !/\s/.test(value));
}
