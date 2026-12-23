// A random key share for the other party in tests. A wallet's own Key 1 always
// comes from its 12 words (keyShareFromMnemonic).

import { generateShareMnemonic, keyShareFromMnemonic } from '../../src/frost/index.js';
import type { KeyShare } from '../../src/frost/types.js';

export const generateKeyShare = (): KeyShare => keyShareFromMnemonic(generateShareMnemonic());
