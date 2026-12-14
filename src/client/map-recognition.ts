// Average hashes and names from https://github.com/dante118/WTwebdev/blob/master/maps.py.
// Each bit is one grayscale cell, left to right and top to bottom, brightest side of the mean set.
const fingerprints: [bigint, string][] = [
  [0x0707937f153ccc5dn, 'Kursk'],
  [0x000000c0f0ffffffn, 'Second Battle of El Alamein'],
  [0x000820e066cf9fffn, 'Frozen Pass'],
  [0x00016000f3ffffb6n, 'Berlin'],
  [0xfe7e73f380070001n, 'Eastern Europe'],
  [0xfffe1808081f1f3fn, 'Finland'],
  [0x8fc68480e6b6acc7n, 'White Rock Fortress'],
  [0x8080e0f4feffedffn, 'Jungle'],
  [0x181a72fcc5e1c103n, 'Battle of Hurtgen Forest'],
  [0x80c48280c3dfbfffn, 'Ash River'],
  [0xfcbcfef8f87cfce0n, 'Karelia'],
  [0x003cf9f3f0e2d22cn, 'Carpathians'],
  [0xb070e0e0c0c1cf9fn, 'Kuban'],
  [0x7d0d0c31b3030301n, 'Mozdok'],
  [0xff0340ffffff2000n, 'Normandy'],
  [0xf0f0f0a2030f1f0fn, 'Poland'],
  [0xfff3f8f0c0c0f0f8n, 'Port Novorossiysk'],
  [0x0cccfc7e7f7efc18n, 'Advance to the Rhine'],
  [0x3f807efcfefcf0f1n, 'Stalingrad'],
  [0xfefefe00c0fefefen, 'Tunisia'],
  [0xf7e54d49e8d8fc3en, 'Volokolamsk'],
  [0xf8f8fcf0f8f8fcfcn, 'Sinai'],
  [0xf8f8f8f0f8f8fcfcn, 'Sinai'],
  [0x2f07030080c1e3dfn, '38th Parallel'],
  [0xf3f7fec341e1c000n, 'Abandoned Factory'],
  [0xdf60809061ffdbd0n, 'Ardennes'],
  [0xe0e0c0c0c0cfffffn, 'Japan'],
  [0x083c1e7c7870f0c0n, 'Fulda'],
  [0xfcfefdff7e380001n, 'Middle East'],
  [0xef0f1f1f0f050a00n, 'Maginot Line'],
  [0x00007e7e7e7e3c00n, 'Italy'],
  [0xfcfcfd9910befc0cn, 'American Desert'],
  [0x013e3c7cfefe7c08n, 'Vietnam'],
  [0x0c3efe78f87c1e0cn, 'Alaska'],
  [0x00307c7c3c3c3c00n, 'Cargo Port'],
  [0x14f4fcfcf8000001n, 'Britain'],
  [0x182070381e1e0000n, 'Malta'],
  [0x0b0f0e1c18182000n, 'Peleliu'],
  [0x080c2700c0f0ff7fn, 'Guadalcanal'],
  [0x07c3181c18e0e370n, 'Iwo Jima'],
  [0xe7efbfb6f0f0f0e0n, 'Spain'],
  [0x0781814169e7f0fbn, 'Khalkhin Gol'],
  [0x0f0f0f6737030301n, 'New Guinea'],
  [0x080503071f1f0f8fn, 'Ruhr'],
  [0xfcf8f0e0fcfcfcfen, 'Sicily'],
  [0x00c00cb88cbcfcffn, 'Korea'],
  [0x70f8f8fe6f6f0200n, 'Honolulu'],
  [0x000018dc3c3fff7bn, 'Afghanistan'],
  [0x1f1f1c09117fe343n, 'Smolensk'],
  [0xfcfcd8e46c0e0080n, 'African Canyon'],
  [0xffc300000000e3ffn, 'Gorge'],
  [0x000000010383cfdfn, 'Foothills'],
  [0xfffc20c0d0c080e0n, 'Cliffed Coast'],
  [0x3f9f47030363c7c4n, 'Alpine Meadows'],
  [0xfffff9f8d8c0c000n, 'Wake Island'],
  [0xf7fef9f8d8c08000n, 'Wake Island'],
  [0xf7fff9f8d8c08000n, 'Wake Island'],
]

// Compare an 8×8 RGBA sample against distinct maps. Multiple captures of one map
// should not compete with each other when deciding if the match is ambiguous.
export function matchMap(pixels: Uint8ClampedArray): string | null {
  if (pixels.length !== 256) return null

  const shades: number[] = []

  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] !== 255) return null
    shades.push(Math.round(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]))
  }
  if (Math.max(...shades) - Math.min(...shades) < 8) return null

  const mean = shades.reduce((sum, value) => sum + value, 0) / shades.length
  const hash = shades.reduce((bits, value) => (bits << 1n) | BigInt(value > mean), 0n)
  const distances = new Map<string, number>()

  for (const [reference, name] of fingerprints) {
    let distance = 0

    for (let bits = hash ^ reference; bits; bits &= bits - 1n) distance++
    distances.set(name, Math.min(distance, distances.get(name) ?? 64))
  }
  const [[name, best], [, next]] = [...distances].sort((a, b) => a[1] - b[1])

  // Prefer an unnamed map over a guess. The closest distinct reference maps differ by six bits.
  return best <= 4 && next - best >= 3 ? name : null
}

// Sample only the full map image, independent of the CSS crop and aircraft overlays.
export function recognizeMap(image: HTMLImageElement): string | null {
  if (image.naturalWidth <= 128 || image.naturalHeight <= 128) return null

  try {
    const canvas = document.createElement('canvas')

    canvas.width = canvas.height = 8
    const context = canvas.getContext('2d')

    if (!context) return null
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, 8, 8)

    return matchMap(context.getImageData(0, 0, 8, 8).data)
  } catch {
    // Pixel access can be disabled even when the browser can display the image.
    return null
  }
}
