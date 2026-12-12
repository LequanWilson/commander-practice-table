/**
 * Loads every hand-written card script. Importing this module is what performs
 * the registrations, so it must be imported after registry.js has finished
 * evaluating -- game.js does that by declaring this import last.
 *
 * To add your own cards: make a file next to staples.js, call `registerCard`,
 * and import it here.
 */

import './scripts/staples.js';

export { hasHandwrittenScript, handwrittenCount, registerCard } from './registry.js';
