// Downloads and caches every raw geodata/label source used by build-maps.mjs.
// Cache lives in .data-cache/ and is gitignored — safe to delete and re-run.
import { mkdir, writeFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import mapshaper from 'mapshaper'
import { COD_SOURCES } from './cod-sources.mjs'

const unzip = promisify(execFile)

const CACHE = resolve(import.meta.dirname, '../.data-cache')
const UA = 'studyge-dev/0.1 (https://github.com/; contact: chernyshenko.eugene@gmail.com)'

const NE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson'
// Eurostat's NUTS geometries: the only open source for EU statistical regions.
const GISCO = 'https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson'

/** @type {{file: string, url: string}[]} */
const DOWNLOADS = [
  { file: 'ne_10m_admin_1.geojson', url: `${NE}/ne_10m_admin_1_states_provinces.geojson` },
  { file: 'ne_10m_admin_0.geojson', url: `${NE}/ne_10m_admin_0_countries.geojson` },
  { file: 'ne_10m_places.geojson', url: `${NE}/ne_10m_populated_places.geojson` },
  { file: 'ne_10m_land.geojson', url: `${NE}/ne_10m_land.geojson` },
  { file: 'nuts3.geojson', url: `${GISCO}/NUTS_RG_01M_2024_4326_LEVL_3.geojson` },
]

// Countries where Natural Earth's admin-1 set is incomplete or outdated.
const GEOBOUNDARIES = [
  { file: 'gb_SVN_ADM2.geojson', iso: 'SVN', level: 'ADM2' }, // 213 občine vs NE's 193
  { file: 'gb_TCD_ADM1.geojson', iso: 'TCD', level: 'ADM1' }, // 23 provinces vs NE's 22
  // Natural Earth predates Mymensingh, split off from Dhaka in 2015.
  { file: 'gb_BGD_ADM1.geojson', iso: 'BGD', level: 'ADM1' },
]

// Russian labels: P150 = "contains administrative territorial entity".
const WIKIDATA_COUNTRIES = [
  'Q215', // Словения
  'Q574', // Восточный Тимор
  'Q836', // Мьянма
  'Q1032', // Нигер
  'Q912', // Мали
  'Q657', // Чад
  'Q929', // ЦАР
  'Q958', // Южный Судан
  'Q159', // Россия
  'Q212', // Украина — четыре области входят в набор субъектов
  'Q184', // Беларусь
  'Q30', // США
  'Q414', // Аргентина
  'Q408', // Австралия
  'Q40', // Австрия
  'Q902', // Бангладеш
  'Q31', // Бельгия
  'Q155', // Бразилия
]

// Some units sit two levels below the country: Wikidata links Belgium to its
// three regions, and the provinces only to those. Asking by class reaches them
// without hard-coding the intermediate entities.
const WIKIDATA_CLASSES = [
  'Q83116', // province of Belgium
]

const COUNTRY_UNITS = `VALUES ?c { ${WIKIDATA_COUNTRIES.map((q) => `wd:${q}`).join(' ')} }
  ?c wdt:P150 ?item .`

// Asked separately rather than UNION-ed into the queries above: combined with
// the area statements the endpoint timed out and answered with a stack trace.
const CLASS_UNITS = `VALUES ?cls { ${WIKIDATA_CLASSES.map((q) => `wd:${q}`).join(' ')} }
  ?item wdt:P31 ?cls .`
const SPARQL = `SELECT ?item ?ru ?en ?native ?iso ?coord ?end WHERE {
  ${COUNTRY_UNITS}
  OPTIONAL { ?item wdt:P300 ?iso }
  OPTIONAL { ?item wdt:P625 ?coord }
  OPTIONAL { ?item p:P31/pq:P582 ?end }
  OPTIONAL { ?item rdfs:label ?ru FILTER(lang(?ru)="ru") }
  OPTIONAL { ?item rdfs:label ?en FILTER(lang(?en)="en") }
  OPTIONAL { ?item skos:altLabel ?native FILTER(lang(?native)="sl") }
}`

// Published areas, used only by scripts/verify-geometry.mjs to check the built
// maps against a source that had no part in building them. Split in two: asking
// for countries and subdivisions at once times the public endpoint out.
const COUNTRY_AREA_SPARQL = `SELECT ?item ?iso3 ?area ?unit ?rank WHERE {
  ?item wdt:P298 ?iso3 ; wdt:P31 wd:Q3624078 .
  ?item p:P2046 ?st .
  ?st psv:P2046 ?v ; wikibase:rank ?rank .
  ?v wikibase:quantityAmount ?area ; wikibase:quantityUnit ?unit .
}`

const SUBDIVISION_AREA_SPARQL = `SELECT ?item ?iso2 ?area ?unit ?rank WHERE {
  ${COUNTRY_UNITS}
  ?item wdt:P300 ?iso2 .
  ?item p:P2046 ?st .
  ?st psv:P2046 ?v ; wikibase:rank ?rank .
  ?v wikibase:quantityAmount ?area ; wikibase:quantityUnit ?unit .
}`

// Russian names for NUTS regions, keyed by the NUTS code that GISCO ships.
const NUTS_NAME_SPARQL = `SELECT ?nuts ?ru ?en WHERE {
  ?item wdt:P31 wd:Q1474320 ; wdt:P605 ?nuts .
  OPTIONAL { ?item rdfs:label ?ru FILTER(lang(?ru)="ru") }
  OPTIONAL { ?item rdfs:label ?en FILTER(lang(?en)="en") }
}`

const NUTS_AREA_SPARQL = `SELECT ?nuts ?area ?unit ?rank WHERE {
  ?item wdt:P31 wd:Q1474320 ; wdt:P605 ?nuts .
  ?item p:P2046 ?st .
  ?st psv:P2046 ?v ; wikibase:rank ?rank .
  ?v wikibase:quantityAmount ?area ; wikibase:quantityUnit ?unit .
}`

// Principal city of each NUTS region, keyed by NUTS code rather than ISO.
const NUTS_SEAT_SPARQL = `SELECT ?nuts ?seatRu ?seatEn ?coord WHERE {
  ?item wdt:P31 wd:Q1474320 ; wdt:P605 ?nuts ; wdt:P36 ?seat .
  ?seat wdt:P625 ?coord .
  OPTIONAL { ?seat rdfs:label ?seatRu FILTER(lang(?seatRu)="ru") }
  OPTIONAL { ?seat rdfs:label ?seatEn FILTER(lang(?seatEn)="en") }
}`

// Administrative seats: which town is the centre of each unit, and where it is.
const SEAT_SPARQL = `SELECT ?item ?iso ?seatRu ?seatEn ?coord WHERE {
  ${COUNTRY_UNITS}
  ?item wdt:P300 ?iso .
  ?item wdt:P36 ?seat .
  ?seat wdt:P625 ?coord .
  OPTIONAL { ?seat rdfs:label ?seatRu FILTER(lang(?seatRu)="ru") }
  OPTIONAL { ?seat rdfs:label ?seatEn FILTER(lang(?seatEn)="en") }
}`

// Separate cache so existing checkouts also fetch centres for newly added maps.
const ADDED_SEAT_SPARQL = SEAT_SPARQL.replace(COUNTRY_UNITS, `
  VALUES ?c { wd:Q115 wd:Q232 wd:Q874 wd:Q148 }
  ?c wdt:P150 ?item .`)
const ADDED_AREA_SPARQL = SUBDIVISION_AREA_SPARQL.replace(COUNTRY_UNITS, `
  VALUES ?c { wd:Q115 wd:Q232 wd:Q874 wd:Q148 }
  ?c wdt:P150 ?item .`)

const CLASS_NAME_SPARQL = `SELECT ?item ?ru ?en ?iso ?coord ?end WHERE {
  ${CLASS_UNITS}
  ?item wdt:P300 ?iso .
  OPTIONAL { ?item wdt:P625 ?coord }
  OPTIONAL { ?item p:P31/pq:P582 ?end }
  OPTIONAL { ?item rdfs:label ?ru FILTER(lang(?ru)="ru") }
  OPTIONAL { ?item rdfs:label ?en FILTER(lang(?en)="en") }
}`

const CLASS_SEAT_SPARQL = `SELECT ?item ?iso ?seatRu ?seatEn ?coord WHERE {
  ${CLASS_UNITS}
  ?item wdt:P300 ?iso ; wdt:P36 ?seat .
  ?seat wdt:P625 ?coord .
  OPTIONAL { ?seat rdfs:label ?seatRu FILTER(lang(?seatRu)="ru") }
  OPTIONAL { ?seat rdfs:label ?seatEn FILTER(lang(?seatEn)="en") }
}`

const CLASS_AREA_SPARQL = `SELECT ?item ?iso2 ?area ?unit ?rank WHERE {
  ${CLASS_UNITS}
  ?item wdt:P300 ?iso2 .
  ?item p:P2046 ?st .
  ?st psv:P2046 ?v ; wikibase:rank ?rank .
  ?v wikibase:quantityAmount ?area ; wikibase:quantityUnit ?unit .
}`

async function exists(path) {
  try {
    const s = await stat(path)
    return s.size > 0
  } catch {
    return false
  }
}

async function download(url, file) {
  const path = resolve(CACHE, file)
  if (await exists(path)) {
    console.log(`  cached  ${file}`)
    return path
  }
  console.log(`  fetch   ${file}`)
  const res = await fetch(url, { headers: { 'User-Agent': UA } })
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`)
  await writeFile(path, Buffer.from(await res.arrayBuffer()))
  return path
}

async function geoBoundaries({ file, iso, level }) {
  const path = resolve(CACHE, file)
  if (await exists(path)) {
    console.log(`  cached  ${file}`)
    return
  }
  const meta = await fetch(`https://www.geoboundaries.org/api/current/gbOpen/${iso}/${level}/`, {
    headers: { 'User-Agent': UA },
  }).then((r) => r.json())
  const entry = Array.isArray(meta) ? meta[0] : meta
  await download(entry.gjDownloadURL, file)
}

// unzip is available on macOS and the Ubuntu CI runner. Extract only the
// requested layer into memory, never arbitrary archive paths into the repo.
async function codBoundaries(source) {
  if (await exists(resolve(CACHE, source.file))) {
    console.log(`  cached  ${source.file}`)
    return
  }
  const archive = await download(source.url, source.archive)
  const extract = async (entry) => (await unzip('unzip', ['-p', archive, entry], {
    encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
  })).stdout
  let geojson
  if (source.entry.endsWith('.shp')) {
    const files = {}
    for (const ext of ['shp', 'dbf', 'prj', 'cpg']) {
      files[`in.${ext}`] = await extract(source.entry.replace(/shp$/, ext))
    }
    // UNHCR's Kazakhstan layer uses Web Mercator, not longitude/latitude.
    const result = await mapshaper.applyCommands(
      '-i in.shp encoding=utf8 -proj wgs84 -o out.json format=geojson', files,
    )
    geojson = JSON.parse(Buffer.from(result['out.json']).toString('utf8'))
  } else {
    geojson = JSON.parse((await extract(source.entry)).toString('utf8'))
  }
  const seen = new Set()
  for (const f of geojson.features) {
    const code = f.properties[source.codeField]
    const region = source.regions[code]
    if (!region) throw new Error(`${source.file}: unknown region ${code}`)
    seen.add(code)
    f.properties = { id: region[0], name: region[1], nameEn: f.properties[source.nameField] }
  }
  for (const code of Object.keys(source.regions)) {
    if (!seen.has(code)) throw new Error(`${source.file}: missing region ${code}`)
  }
  const result = await mapshaper.applyCommands(
    '-i in.json -dissolve id copy-fields=name,nameEn -o out.json format=geojson',
    { 'in.json': JSON.stringify(geojson) },
  )
  await writeFile(resolve(CACHE, source.file), result['out.json'])
}

async function wikidata(file, query) {
  const path = resolve(CACHE, file)
  if (await exists(path)) {
    console.log(`  cached  ${file}`)
    return
  }
  console.log(`  fetch   ${file}`)
  // The public endpoint returns 502/504 under load often enough that a single
  // attempt makes `npm run data` flaky; back off and try again.
  let lastStatus = 0
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(`https://query.wikidata.org/sparql?query=${encodeURIComponent(query)}`, {
      headers: { Accept: 'application/sparql-results+json', 'User-Agent': UA },
    })
    if (res.ok) {
      const body = await res.text()
      // A timed-out query comes back as HTTP 200 with a Java stack trace, which
      // was being cached as if it were data and broke the build much later.
      try {
        const parsed = JSON.parse(body)
        if (!Array.isArray(parsed?.results?.bindings)) throw new Error('no bindings')
        await writeFile(path, body)
        return
      } catch {
        console.log(`          ответ не похож на результат SPARQL, повтор`)
      }
    } else {
      lastStatus = res.status
    }
    if (attempt < 4) {
      const wait = attempt * 15_000
      console.log(`          HTTP ${res.status}, повтор через ${wait / 1000} с`)
      await new Promise((done) => setTimeout(done, wait))
    }
  }
  throw new Error(`wikidata ${file} -> HTTP ${lastStatus} после 4 попыток`)
}

await mkdir(CACHE, { recursive: true })
console.log('sources:')
for (const d of DOWNLOADS) await download(d.url, d.file)
for (const g of GEOBOUNDARIES) await geoBoundaries(g)
for (const source of COD_SOURCES) await codBoundaries(source)
await wikidata('wikidata_added_seats.json', ADDED_SEAT_SPARQL)
await wikidata('wikidata_added_areas.json', ADDED_AREA_SPARQL)
await wikidata('wikidata_admin_ru.json', SPARQL)
await wikidata('wikidata_areas_countries.json', COUNTRY_AREA_SPARQL)
await wikidata('wikidata_areas_subdivisions.json', SUBDIVISION_AREA_SPARQL)
await wikidata('wikidata_seats.json', SEAT_SPARQL)
await wikidata('wikidata_class_names.json', CLASS_NAME_SPARQL)
await wikidata('wikidata_class_seats.json', CLASS_SEAT_SPARQL)
await wikidata('wikidata_class_areas.json', CLASS_AREA_SPARQL)
await wikidata('wikidata_nuts_ru.json', NUTS_NAME_SPARQL)
await wikidata('wikidata_nuts_seats.json', NUTS_SEAT_SPARQL)
await wikidata('wikidata_nuts_areas.json', NUTS_AREA_SPARQL)
console.log('done')
