/**
 * Component metadata types. Types only: the docs app imports this module, and an import of the
 * build pipeline here would make `next build` type-check the whole CLI against whichever Vite and
 * Angular copies the workspace resolves.
 */
import type { DocAnnotation, TypeNode } from 'handoff-docgen';

export interface ComponentMetadata {
  title: string;
  type?: string;
  group?: string;
  description: string;
  properties: { [key: string]: SlotMetadata };
}

export enum SlotType {
  TEXT = 'text',
  IMAGE = 'image',
  BUTTON = 'button',
  ARRAY = 'array',
  NUMBER = 'number',
  BOOLEAN = 'boolean',
  OBJECT = 'object',
  FUNCTION = 'function',
  ENUM = 'enum',
  ANY = 'any',
}

/**
 * A slot type as declared in a catalog item: a `SlotType` member or its string value, so
 * `type: 'text'` type-checks in a declaration's `properties` the same as `type: SlotType.TEXT`.
 */
export type SlotTypeValue = SlotType | `${SlotType}`;

export interface SlotMetadata {
  id?: string;
  name: string;
  description: string;
  generic: string;
  default?: string | number | boolean | object | any[] | null;
  type: SlotTypeValue;
  // used if type is array
  items?: {
    type: SlotTypeValue;
    properties?: { [key: string]: SlotMetadata };
  };
  // Used if type is object
  properties?: { [key: string]: SlotMetadata };
  key?: string;
  rules?: RuleObject;
  docgenType?: string;
  deepType?: TypeNode;
  typeRefs?: string[];
  warnings?: string[];
  annotations?: DocAnnotation[];
}

export type RuleObject = {
  required?: boolean;
  content?: {
    min: number;
    max: number;
  };
  dimensions?: {
    width: number;
    height: number;
    min: {
      width: number;
      height: number;
    };
    max: {
      width: number;
      height: number;
    };
    recommend: {
      width: number;
      height: number;
    };
  };
  filesize?: number;
  filetype?: string;
  pattern?: string;
};
