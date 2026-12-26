/**
 * SID file version 5 (HVSC #86, DOCUMENTS/SID_file_format.txt): the SID addresses, the texts and the song length table.
 */

const TEXT_START = 0x16;
const TEXT_BYTES = 96;
const MAX_SIDS = 15;
/** Byte steps between SIDs for address layouts 0 to 6; two steps alternate. */
const STEPS: readonly (readonly number[])[] = [[0x20], [0x40], [0x80], [0x100], [0x20, 0x60], [0x20, 0xe0], [0x100, 0x300]];

export interface SidV5Fields {
  /** The address of every SID, the first at $D400; undefined when the header names a reserved or overfull layout. */
  sidAddresses?: number[];
  /** Name, author and release text, which share 96 bytes. */
  texts: Uint8Array[];
  /** The tune needs the FM chip of an SFX Sound Expander or FM-YAM. */
  fmChip: boolean;
  /** Bytes at the end of the file that hold song lengths and do not reach the C64. */
  songLengthBytes: number;
}

/** Reads the fields that version 5 defines differently. The caller has checked the version and the header size. */
export function readSidV5(buffer: Uint8Array): SidV5Fields {
  const flags = (buffer[0x76]! << 8) | buffer[0x77]!;
  const songs = (buffer[0x0e]! << 8) | buffer[0x0f]!;
  return {
    sidAddresses: addresses(buffer[0x7a]!, buffer[0x7b]!),
    texts: texts(buffer.subarray(TEXT_START, TEXT_START + TEXT_BYTES)),
    fmChip: (flags & 0x800) !== 0,
    songLengthBytes: flags & 0x400 ? 4 * songs : 0,
  };
}

function addresses(config: number, start: number): number[] | undefined {
  if (config === 0) return [0xd400];
  const steps = STEPS[config >> 4];
  const count = config & 0x0f;
  if (!steps || count < 2 || count > MAX_SIDS) return undefined;
  // $D7E0 is followed by $DE00.
  const after = (address: number, step: number): number => {
    const next = address + step;
    return address <= 0xd7e0 && next > 0xd7e0 ? next + 0x600 : next;
  };
  const out = [0xd400];
  let step = 0;
  // The format has an invalid start address mean the default one.
  const valid = (start & 1) === 0 && ((start >= 0x42 && start <= 0x7e) || start >= 0xe0);
  let next = !valid ? after(0xd400, steps[step++ % steps.length]!) : 0xd000 | (start << 4);
  while (out.length < count) {
    if (next > 0xdfe0) return undefined;
    out.push(next);
    next = after(next, steps[step++ % steps.length]!);
  }
  return out;
}

/** Three texts that follow each other, or, where that does not give three, the fixed fields of the older versions. */
function texts(area: Uint8Array): Uint8Array[] {
  const packed: Uint8Array[] = [];
  let at = 0;
  while (at < area.length && packed.length < 3) {
    const nul = area.indexOf(0, at);
    const end = nul < 0 ? area.length : nul;
    if (end === at) break;
    packed.push(area.subarray(at, end));
    for (at = end; at < area.length && area[at] === 0;) at++;
  }
  if (packed.length === 3 && at === area.length) return packed;
  return [0, 32, 64].map((offset) => {
    const field = area.subarray(offset, offset + 32);
    const nul = field.indexOf(0);
    return nul < 0 ? field : field.subarray(0, nul);
  });
}
