/**
 * Dependency-free JSON Schema subset validator.
 *
 * Supported keywords:
 *   type (object | string | number | integer | boolean | array | null, or array of types),
 *   required, properties, additionalProperties (boolean or schema), enum,
 *   minimum / maximum, minLength / maxLength, items, minItems / maxItems.
 *
 * Returns field-level structured errors instead of throwing.
 */

export type JsonSchemaType =
  | 'object'
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'array'
  | 'null'

export interface JsonSchema {
  type?: JsonSchemaType | JsonSchemaType[]
  properties?: Record<string, JsonSchema>
  required?: string[]
  additionalProperties?: boolean | JsonSchema
  enum?: unknown[]
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  items?: JsonSchema
  minItems?: number
  maxItems?: number
  [key: string]: unknown
}

export interface SchemaValidationIssue {
  path: string
  /** Alias of `path` for callers that think in terms of fields. */
  field: string
  keyword: string
  message: string
}

export interface SchemaValidationResult {
  valid: boolean
  errors: SchemaValidationIssue[]
}

export class SchemaValidationError extends Error {
  readonly errors: SchemaValidationIssue[]
  readonly issues: SchemaValidationIssue[]

  constructor(message: string, errors: SchemaValidationIssue[]) {
    super(message)
    this.name = 'SchemaValidationError'
    this.errors = errors
    this.issues = errors
    Object.setPrototypeOf(this, SchemaValidationError.prototype)
  }
}

const ALLOWED_TYPES = new Set<string>([
  'object',
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'null',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function issue(path: string, keyword: string, message: string): SchemaValidationIssue {
  return { path, field: path, keyword, message }
}

function childPath(base: string, key: string): string {
  return base ? `${base}.${key}` : key
}

function arrayPath(base: string, index: number): string {
  return `${base}[${index}]`
}

function matchesType(type: JsonSchemaType, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isPlainObject(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return false
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, i) => deepEqual(item, b[i]))
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aObj = a as Record<string, unknown>
    const bObj = b as Record<string, unknown>
    const aKeys = Object.keys(aObj)
    const bKeys = Object.keys(bObj)
    if (aKeys.length !== bKeys.length) return false
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(bObj, key) && deepEqual(aObj[key], bObj[key]))
  }
  return false
}

/** Validate the JSON Schema definition itself (used by `registerSchema`). */
export function validateSchemaDefinition(schema: unknown): SchemaValidationIssue[] {
  const errors: SchemaValidationIssue[] = []

  const walk = (node: unknown, path: string): void => {
    if (!isPlainObject(node)) {
      errors.push(issue(path, 'schema', 'schema node must be an object'))
      return
    }
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type]
      if (types.length === 0) {
        errors.push(issue(childPath(path, 'type'), 'type', 'type must not be an empty array'))
      }
      for (const type of types) {
        if (typeof type !== 'string' || !ALLOWED_TYPES.has(type)) {
          errors.push(
            issue(
              childPath(path, 'type'),
              'type',
              `unsupported type ${JSON.stringify(type)}; expected one of ${[...ALLOWED_TYPES].join(', ')}`,
            ),
          )
        }
      }
    }
    if (node.properties !== undefined) {
      if (!isPlainObject(node.properties)) {
        errors.push(issue(childPath(path, 'properties'), 'properties', 'properties must be an object'))
      } else {
        for (const [key, child] of Object.entries(node.properties)) {
          walk(child, childPath(childPath(path, 'properties'), key))
        }
      }
    }
    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || node.required.some((key) => typeof key !== 'string')) {
        errors.push(issue(childPath(path, 'required'), 'required', 'required must be an array of strings'))
      }
    }
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || node.enum.length === 0) {
        errors.push(issue(childPath(path, 'enum'), 'enum', 'enum must be a non-empty array'))
      }
    }
    for (const keyword of ['minimum', 'maximum'] as const) {
      if (node[keyword] !== undefined) {
        if (typeof node[keyword] !== 'number' || !Number.isFinite(node[keyword] as number)) {
          errors.push(issue(childPath(path, keyword), keyword, `${keyword} must be a finite number`))
        }
      }
    }
    for (const keyword of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
      if (node[keyword] !== undefined) {
        const value = node[keyword]
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          errors.push(issue(childPath(path, keyword), keyword, `${keyword} must be a non-negative number`))
        }
      }
    }
    if (
      node.minLength !== undefined &&
      node.maxLength !== undefined &&
      typeof node.minLength === 'number' &&
      typeof node.maxLength === 'number' &&
      node.minLength > node.maxLength
    ) {
      errors.push(issue(childPath(path, 'minLength'), 'minLength', 'minLength must not exceed maxLength'))
    }
    if (node.additionalProperties !== undefined) {
      if (typeof node.additionalProperties !== 'boolean') {
        if (!isPlainObject(node.additionalProperties)) {
          errors.push(
            issue(
              childPath(path, 'additionalProperties'),
              'additionalProperties',
              'additionalProperties must be a boolean or a schema object',
            ),
          )
        } else {
          walk(node.additionalProperties, childPath(path, 'additionalProperties'))
        }
      }
    }
    if (node.items !== undefined) {
      if (!isPlainObject(node.items)) {
        errors.push(issue(childPath(path, 'items'), 'items', 'items must be a schema object'))
      } else {
        walk(node.items, childPath(path, 'items'))
      }
    }
  }

  walk(schema, '')
  return errors
}

function validateNode(
  schema: JsonSchema,
  value: unknown,
  path: string,
  errors: SchemaValidationIssue[],
): void {
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const ok = types.some((type) => matchesType(type, value))
    if (!ok) {
      errors.push(
        issue(
          path,
          'type',
          `must be ${types.length === 1 ? types[0] : `one of ${types.join(' | ')}`}`,
        ),
      )
      // Further keyword checks would just add noise for a wrong-typed value.
      return
    }
  }

  if (schema.enum !== undefined) {
    if (!schema.enum.some((allowed) => deepEqual(allowed, value))) {
      errors.push(
        issue(
          path,
          'enum',
          `must be one of: ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`,
        ),
      )
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(issue(path, 'minimum', `must be >= ${schema.minimum}`))
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(issue(path, 'maximum', `must be <= ${schema.maximum}`))
    }
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(issue(path, 'minLength', `must have length >= ${schema.minLength}`))
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(issue(path, 'maxLength', `must have length <= ${schema.maxLength}`))
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(issue(path, 'minItems', `must have at least ${schema.minItems} item(s)`))
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(issue(path, 'maxItems', `must have at most ${schema.maxItems} item(s)`))
    }
    if (schema.items !== undefined) {
      value.forEach((item, index) => validateNode(schema.items as JsonSchema, item, arrayPath(path, index), errors))
    }
  }

  if (isPlainObject(value)) {
    if (schema.required !== undefined) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
          errors.push(issue(childPath(path, key), 'required', 'is required'))
        }
      }
    }
    const properties = schema.properties ?? {}
    for (const [key, childSchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined) {
        validateNode(childSchema, value[key], childPath(path, key), errors)
      }
    }
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
      for (const key of Object.keys(value)) {
        if (Object.prototype.hasOwnProperty.call(properties, key)) continue
        if (schema.additionalProperties === false) {
          errors.push(issue(childPath(path, key), 'additionalProperties', 'is not allowed'))
        } else if (isPlainObject(schema.additionalProperties)) {
          validateNode(
            schema.additionalProperties as JsonSchema,
            value[key],
            childPath(path, key),
            errors,
          )
        }
      }
    }
  }
}

/** Validate a record against a JSON Schema subset. Never throws. */
export function validateJsonSchema(schema: JsonSchema, value: unknown): SchemaValidationResult {
  const errors: SchemaValidationIssue[] = []
  validateNode(schema, value, '', errors)
  return { valid: errors.length === 0, errors }
}

/** Short alias for callers that prefer `validateSchema(schema, value)`. */
export const validateSchema = validateJsonSchema
