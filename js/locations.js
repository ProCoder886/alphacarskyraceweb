/**
 * ALPHA SKY CAR RACE 3D — locations.js
 * ---------------------------------------------------------------------------
 * The venue roster: six authored locations plus RANDOM.
 *
 * The race itself never touches the ground. Every location describes the LAND
 * the suspended rollercoaster road is strung above — what the valley floor is
 * made of, what has been built on it, what grows there and what the air over
 * it looks like. You see all of it from a road hanging six hundred to two
 * thousand metres over the top of it.
 *
 * THERE IS NO WATER ANYWHERE. What used to be hydrology is `drainage`: the
 * shape water WOULD have cut — braided channels, scoured basins, the flats a
 * delta leaves behind — laid down in dry bed material. The landform is what
 * made these places read as places; the water was never doing the work.
 *
 * WEATHER IS RATIONED. Exactly one venue is cold (Dense Ice Mountains) and
 * exactly one is properly wet (Rural Village City, which gets the storm front),
 * so a weather state says something about WHERE YOU ARE rather than being
 * reshuffled noise every launch. CLEAR flies everywhere and is the default.
 *
 * A LOCATION IS A WORLD TYPE, NOT A FIXED MAP. Nothing here describes a place —
 * it describes the *rules* a place is grown from. Picking Green Valley twice
 * gives two different valleys, two different road networks, two different towns
 * and two different skies, both unmistakably Green Valley. The run seed does
 * the varying; this file constrains it.
 *
 * Every field is a knob the generators in world.js read:
 *
 *   relief      terrain noise — scale, height, ridge/plateau character
 *   drainage    dry channels and dry basins — the LANDFORM water leaves behind
 *   civil       what gets built, how densely, how tall, and lit or not
 *   flora       which species grow, which flowers bed, where the tree line is
 *   roads       ground corridors, dirt tracks, flyovers, bridges, traffic
 *   venues      sports and entertainment structures eligible here
 *   landmark    the one-per-chunk hero structures
 *   coaster     how the SKY ROAD itself is built here — deck material, rail
 *               colour, pylon style, how high it is slung and how hard it turns
 *   weather     the states the menu will let you race here
 *
 * `props` is the older per-chunk density block and is still read directly by
 * the instanced scatter, so it stays. Nothing in this module imports anything —
 * it is the root of the dependency graph.
 */

/* ---------------------------------------------------------------------------
 * VOCABULARIES
 * ------------------------------------------------------------------------
 * The generators switch on these strings, so a typo in a location's list is a
 * silently missing building rather than a crash. Keep the lists authoritative.
 * ------------------------------------------------------------------------ */

/** Civilian structure kinds the structure library can build. */
export const STRUCTURE_KINDS = [
  'house', 'neighbourhood', 'apartment', 'hotel', 'office', 'bank', 'government',
  'church', 'school', 'hospital', 'fireStation', 'policeStation', 'gasStation',
  'market', 'mall', 'cinema', 'restaurant', 'warehouse', 'industrial', 'factory',
  'construction', 'powerStation', 'waterTreatment', 'commsTower',
  'skyscraper', 'glassTower', 'twinTowers', 'statue', 'monument',
  'barn', 'farm', 'windmill', 'waterTower', 'well', 'dock', 'lodge',
  'researchStation', 'rescueStation', 'observatory', 'skiResort',
  'miningRig', 'solarFarm', 'truckStop', 'floodStation', 'stiltHouse',
];

/** Sports and entertainment venue kinds. */
export const VENUE_KINDS = [
  'footballStadium', 'cricketStadium', 'sportsComplex', 'golfCourse',
  'racingArena', 'sportsGround', 'concertGround', 'amusementPark',
  'ferrisWheel', 'circus', 'themePark',
];

/** Ground vehicle kinds the traffic system can spawn. */
export const VEHICLE_KINDS = [
  'car', 'taxi', 'bus', 'truck', 'van', 'ambulance', 'police',
  'fireTruck', 'construction', 'fuelTruck', 'tractor',
];

/** Tree species. `pine`/`conifer` are the cold set, the rest are warm. */
export const TREE_SPECIES = [
  'pine', 'conifer', 'rosewood', 'gulmohar', 'broadleaf', 'palm', 'karst', 'dead',
];

/** Flower bed kinds. */
export const FLOWER_KINDS = ['daffodil', 'whiteLily', 'wild'];

/**
 * Sky-road deck styles. The road builder in world.js switches on these for the
 * deck material, the rail colour and the shape of the pylons carrying it.
 */
export const COASTER_STYLES = ['tarmac', 'sandstone', 'timber', 'ice', 'neonSteel', 'stone'];

/* Shorthand so the tables below stay readable. */
const L = (o) => o;

/* ---------------------------------------------------------------------------
 * THE ROSTER
 * ------------------------------------------------------------------------ */

export const LOCATIONS = [
  /* =======================================================================
   * 1 · GREEN VALLEY — rolling green basin · EASY · ×0.72  [DEFAULT]
   * The venue every new driver opens on and the one every system is tuned
   * against. A wide green trough between forested shoulders, cut end to end by
   * the braided dry channels of an old river. The most generous road on the
   * circuit: broad deck, gentle banking, long sightlines and weather that never
   * takes the horizon away from you.
   * ==================================================================== */
  L({
    id: 'valley', name: 'GREEN VALLEY', short: 'Valley', order: 0, difficulty: 0.72,
    desc: 'A vast green valley under fast-moving cloud. The sky road runs the length of the basin on slender white pylons, over braided dry channels, terraced hill shoulders and market towns strung along the beds.',
    racing: 'Wide, flowing lines with fast sweeping banked corners and long full-throttle runs down the open basin.',
    ground: {
      base: 0x33502c, high: 0x74855c, low: 0x203722, rock: 0x5a5b52,
      snowLine: 2600, water: 0x1d3b4a, bed: 0x8d8a6e,
    },
    relief: { scale: 0.00042, height: 880, ridge: 0.42, roughness: 0.52, plateau: 0.26, water: 0.20 },
    props: { trees: 1.05, buildings: 0.44, rocks: 0.38, towers: 0.24, farms: 0.40 },
    drainage: { channels: 1.30, basins: 0.80, bowls: 0.80 },
    civil: {
      coverage: 0.58, scale: 'town', density: 0.66, skyline: 0.26, night: false,
      styles: ['house', 'neighbourhood', 'church', 'school', 'hospital', 'bank', 'market',
        'fireStation', 'gasStation', 'hotel', 'restaurant', 'well', 'barn', 'dock', 'waterTower',
        'apartment', 'office', 'mall'],
    },
    flora: {
      trees: ['pine', 'conifer', 'rosewood', 'gulmohar', 'broadleaf'],
      flowers: ['daffodil', 'whiteLily', 'wild'], grass: 1.0, density: 1.15, treeLine: 2300,
    },
    roads: { main: 0.85, dirt: 0.70, elevated: 0.14, bridges: 0.90, style: 'asphalt', traffic: 0.75 },
    venues: ['footballStadium', 'sportsGround', 'golfCourse', 'concertGround', 'cricketStadium'],
    landmark: ['giantRiverBridge', 'deltaArch', 'riversideStadium', 'botanicalGarden',
      'hilltopMonument', 'terraceViaduct'],
    hazards: ['crosswind', 'lowCloud'],
    /* ---- the sky road -------------------------------------------------
     * `deck` picks the surface, `rail` the guard-rail emissive, `pylon` the
     * support silhouette. `height` is the metres of clear air the road is
     * carried above the terrain it crosses, `curve` scales how hard the route
     * generator is allowed to turn, and `width` scales the deck. */
    coaster: {
      deck: 'tarmac', pylon: 'lattice', rail: 0xff3a3a, glow: 0xff6b4a,
      height: [520, 1150], curve: 0.90, width: 1.12, banking: 1.0, loops: 0.55,
    },
    weather: ['clear', 'brightSun', 'partlyCloudy', 'floatingClouds',
      'suspendedClouds', 'goldenHour', 'sunrise', 'dawn', 'sunset', 'overcast', 'cloudy', 'fog'],
    times: ['noon', 'morning', 'afternoon', 'goldenHour', 'sunrise', 'sunset'],
    accent: 0x7fdc6a, fogTint: 0xa9c4b4,
  }),

  /* =======================================================================
   * 2 · DESERT DELTA — dunes, mesas and dry beds · MEDIUM · ×0.95
   * The delta after the water left. `drainage.channels` is high and every one
   * of them is empty, which is what gives the flats their braided look from a
   * road two kilometres over the top of them. Enormous sightlines both ways.
   * ==================================================================== */
  L({
    id: 'desert', name: 'DESERT DELTA', short: 'Delta', order: 1, difficulty: 0.95,
    desc: 'Endless dunes broken by mesa fields and the braided dry beds of a delta that has not seen water in an age. Thermals shove the car around and dust erases the horizon without notice.',
    racing: 'Extremely long sightlines, huge radius sweepers and wide-open top-speed running across the flats.',
    ground: {
      base: 0xc9a06a, high: 0xe6cfa2, low: 0x8f6b42, rock: 0xa5703f,
      snowLine: 9999, water: 0x3c6b6b, bed: 0xd8c294,
    },
    relief: { scale: 0.00030, height: 740, ridge: 0.36, roughness: 0.42, plateau: 0.58, water: 0.06 },
    props: { trees: 0.10, buildings: 0.36, rocks: 0.78, towers: 0.34, farms: 0.08 },
    drainage: { channels: 1.45, basins: 0.85, bowls: 0.70 },
    civil: {
      coverage: 0.42, scale: 'town', density: 0.48, skyline: 0.34, night: true,
      styles: ['house', 'neighbourhood', 'gasStation', 'truckStop', 'warehouse', 'hotel',
        'miningRig', 'solarFarm', 'industrial', 'factory', 'market', 'waterTower', 'commsTower'],
    },
    flora: {
      trees: ['palm', 'dead'], flowers: ['wild'], grass: 0.10, density: 0.22, treeLine: 9999,
    },
    roads: { main: 0.90, dirt: 0.95, elevated: 0.12, bridges: 0.45, style: 'asphalt', traffic: 0.70 },
    venues: ['racingArena', 'amusementPark', 'footballStadium', 'sportsGround'],
    landmark: ['desertStatue', 'abandonedMine', 'wadiGate', 'canyonBridge', 'desertPark',
      'mesaArch', 'solarTowerField'],
    hazards: ['thermal', 'dust', 'sandDrift'],
    coaster: {
      deck: 'sandstone', pylon: 'monolith', rail: 0xff5a1e, glow: 0xffa23c,
      height: [640, 1400], curve: 0.80, width: 1.18, banking: 0.9, loops: 0.45,
    },
    weather: ['clear', 'brightSun', 'floatingClouds', 'goldenHour', 'sunrise', 'sunset',
      'dawn', 'dustStorm', 'partlyCloudy', 'cloudy', 'heatHaze'],
    times: ['noon', 'afternoon', 'sunset', 'sunrise', 'goldenHour'],
    accent: 0xffb35c, fogTint: 0xd9b183,
  }),

  /* =======================================================================
   * 3 · FOREST BASIN — deep timber bowl · HARD · ×1.10
   * Unbroken canopy filling a steep bowl, with limestone spires standing out
   * of it. Visibility is taken by HAZE and by cloud caught between the towers,
   * never by rain. The road runs low here — inside the bowl, not over it — so
   * the spires are things you go BETWEEN.
   * ==================================================================== */
  L({
    id: 'forest', name: 'FOREST BASIN', short: 'Basin', order: 2, difficulty: 1.10,
    desc: 'A steaming timber bowl walled in by limestone spires, with cloud hanging in the gaps between them. The road is slung low across the basin and the towers of rock are barely a deck-width apart.',
    racing: 'Low visibility, tight technical sequences and blind crests between the karst towers. Technical throughout.',
    ground: {
      base: 0x1f4a26, high: 0x3f6b32, low: 0x123219, rock: 0x4c5340,
      snowLine: 9999, water: 0x14494a, bed: 0x7d7a5c,
    },
    relief: { scale: 0.00050, height: 900, ridge: 0.74, roughness: 0.72, plateau: 0.14, water: 0.30 },
    props: { trees: 1.45, buildings: 0.34, rocks: 0.62, towers: 0.22, farms: 0.16 },
    drainage: { channels: 1.55, basins: 0.55, bowls: 1.00 },
    civil: {
      coverage: 0.50, scale: 'town', density: 0.55, skyline: 0.20, night: true,
      styles: ['house', 'stiltHouse', 'neighbourhood', 'school', 'hospital', 'market',
        'church', 'bank', 'fireStation', 'hotel', 'dock', 'warehouse', 'well'],
    },
    flora: {
      trees: ['broadleaf', 'palm', 'karst', 'rosewood', 'gulmohar', 'pine', 'conifer'],
      flowers: ['whiteLily', 'daffodil', 'wild'], grass: 1.20, density: 1.50, treeLine: 2000,
    },
    roads: { main: 0.60, dirt: 0.85, elevated: 0.18, bridges: 1.20, style: 'country', traffic: 0.55 },
    venues: ['sportsGround', 'concertGround', 'footballStadium', 'circus'],
    landmark: ['karstSpire', 'canopyArch', 'ruinTemple', 'stiltDocks', 'archBridge', 'jungleZiggurat'],
    hazards: ['lowCloud', 'mist', 'canopyShear'],
    coaster: {
      deck: 'timber', pylon: 'timberBent', rail: 0xff2f2f, glow: 0xff8a4a,
      height: [340, 780], curve: 1.20, width: 0.94, banking: 1.15, loops: 0.85,
    },
    weather: ['clear', 'fog', 'fogBank', 'cloudy', 'overcast', 'dawn', 'suspendedClouds',
      'floatingClouds', 'goldenHour', 'sunrise', 'sunset', 'mistRain'],
    times: ['sunrise', 'morning', 'noon', 'dawn', 'sunset'],
    accent: 0x54e08a, fogTint: 0xa8c7ae,
  }),

  /* =======================================================================
   * 4 · DENSE ICE MOUNTAINS — the one cold venue · HARD · ×1.28
   * THE ONLY COLD PLACE ON THE CIRCUIT. Snow, whiteout and frozen fog exist
   * here and nowhere else, which is what makes arriving here feel like
   * arriving somewhere rather than like the weather being reshuffled. Tallest
   * relief on the roster, and the road is glazed: less grip, longer braking.
   * ==================================================================== */
  L({
    id: 'ice', name: 'DENSE ICE MOUNTAINS', short: 'Ice', order: 3, difficulty: 1.28,
    desc: 'A frozen range of enormous glaciers, snow-loaded serrated peaks and frozen valleys. The deck carries a permanent glaze of ice, whiteout squalls arrive with no warning and the drop off either rail is two thousand metres.',
    racing: 'Reduced grip, reduced visibility, narrow passes between shelf walls and sudden ice formations across the deck.',
    ground: {
      base: 0xd8e6ef, high: 0xffffff, low: 0x9fb9cc, rock: 0x6d7c8a,
      snowLine: 200, water: 0x2b5c78, bed: 0xa8bccb,
    },
    relief: { scale: 0.00033, height: 2200, ridge: 0.92, roughness: 0.66, plateau: 0.18, water: 0.28 },
    props: { trees: 0.30, buildings: 0.30, rocks: 1.05, towers: 0.26, farms: 0 },
    drainage: { channels: 0.85, basins: 0.55, bowls: 0.85 },
    civil: {
      coverage: 0.30, scale: 'village', density: 0.34, skyline: 0.16, night: true,
      styles: ['researchStation', 'rescueStation', 'lodge', 'observatory', 'skiResort',
        'hospital', 'gasStation', 'house', 'church', 'waterTower', 'commsTower'],
    },
    flora: {
      trees: ['pine', 'conifer', 'dead'], flowers: [], grass: 0.12, density: 0.42, treeLine: 1250,
    },
    roads: { main: 0.55, dirt: 0.45, elevated: 0.05, bridges: 0.55, style: 'ice', traffic: 0.35 },
    venues: ['sportsGround'],
    landmark: ['glacierObservatory', 'iceArch', 'iceTunnel', 'seracGate', 'shelfWall'],
    hazards: ['iceSheet', 'whiteout', 'crosswind'],
    coaster: {
      deck: 'ice', pylon: 'seracColumn', rail: 0xff4d4d, glow: 0x9fe8ff,
      height: [700, 1900], curve: 1.05, width: 0.98, banking: 1.25, loops: 0.70,
      grip: 0.72,
    },
    weather: ['snow', 'heavySnow', 'frozenFog', 'clear', 'brightSun', 'overcast', 'darkClouds',
      'fogBank', 'partlyCloudy', 'sunset', 'blizzard'],
    times: ['morning', 'noon', 'dusk', 'afternoon', 'sunset'],
    accent: 0x9fe8ff, fogTint: 0xcfe3f2,
  }),

  /* =======================================================================
   * 5 · URBAN MODERN CITY — glass metropolis · MEDIUM · ×1.15
   * The road runs BETWEEN the towers, not over them: highest `skyline` and
   * `roads.elevated` on the roster, and the densest daytime traffic anywhere
   * underneath. Every pylon lands on a rooftop or a plaza.
   * ==================================================================== */
  L({
    id: 'city', name: 'URBAN MODERN CITY', short: 'City', order: 4, difficulty: 1.15,
    desc: 'A living metropolis of glass towers, elevated arterials and tunnel sections. The sky road threads the gaps between the towers on steel pylons that land on the roofs, with twelve million people moving underneath it.',
    racing: 'High-speed urban running between buildings, through tower gaps and along the rooftops. The walls are glass and they are not a suggestion.',
    ground: {
      base: 0x3c4149, high: 0x596069, low: 0x24282e, rock: 0x454a52,
      snowLine: 9999, water: 0x1c3040, bed: 0x6c7079,
    },
    relief: { scale: 0.00026, height: 380, ridge: 0.22, roughness: 0.30, plateau: 0.76, water: 0.16 },
    props: { trees: 0.38, buildings: 1.80, rocks: 0.10, towers: 1.30, farms: 0 },
    drainage: { channels: 0.70, basins: 0.30, bowls: 0.30 },
    civil: {
      coverage: 0.72, scale: 'metropolis', density: 1.05, skyline: 1.00, night: true, neon: 0.75,
      styles: ['skyscraper', 'glassTower', 'twinTowers', 'office', 'bank', 'government',
        'apartment', 'hotel', 'mall', 'cinema', 'restaurant', 'market', 'hospital', 'school',
        'fireStation', 'policeStation', 'gasStation', 'neighbourhood', 'statue', 'commsTower',
        'powerStation', 'waterTreatment', 'construction', 'warehouse'],
    },
    flora: {
      trees: ['broadleaf', 'pine', 'rosewood', 'gulmohar'],
      flowers: ['daffodil', 'whiteLily'], grass: 0.45, density: 0.35, treeLine: 9999, parks: 0.8,
    },
    roads: { main: 1.00, dirt: 0.10, elevated: 0.90, bridges: 0.85, style: 'urban', traffic: 1.40, tunnels: 0.5 },
    venues: ['footballStadium', 'cricketStadium', 'sportsComplex', 'golfCourse',
      'amusementPark', 'ferrisWheel', 'racingArena', 'concertGround'],
    landmark: ['cityStatue', 'centralBankTower', 'twinTowerComplex', 'giantStadium',
      'metroStation', 'majorBridge', 'megaSpire', 'civicArch'],
    hazards: ['towerWake', 'lowCloud', 'holoGlare'],
    coaster: {
      deck: 'neonSteel', pylon: 'steelBox', rail: 0xff1f4a, glow: 0xff2f6a,
      height: [420, 980], curve: 1.15, width: 1.02, banking: 1.1, loops: 0.95,
    },
    weather: ['clear', 'brightSun', 'cloudy', 'floatingClouds', 'suspendedClouds',
      'goldenHour', 'sunrise', 'sunset', 'dawn', 'overcast', 'darkClouds', 'night', 'neonNight'],
    times: ['morning', 'noon', 'afternoon', 'goldenHour', 'sunset', 'night'],
    accent: 0x64c8ff, fogTint: 0xb9c6d2,
  }),

  /* =======================================================================
   * 6 · RURAL VILLAGE CITY — farmland town, and the weather · MEDIUM · ×0.88
   * Patchwork farmland and hamlets that grew into a market town, on the
   * gentlest terrain on the roster. THE ONE WET VENUE: rain, storm and
   * lightning exist here and nowhere else, so a storm reads as an event rather
   * than as background noise. Fast when it is dry and a genuinely different
   * car when it is not.
   * ==================================================================== */
  L({
    id: 'village', name: 'RURAL VILLAGE CITY', short: 'Village', order: 5, difficulty: 0.88,
    desc: 'Patchwork farmland, hamlets and windmill ridges that grew into one long market town. The softest terrain on the circuit — and the only place on it that rains, which turns the whole road into a different problem.',
    racing: 'Fast, open and forgiving when dry: long straights and sweeping turns. In the wet the deck stops giving anything back.',
    ground: {
      base: 0x5c7a3e, high: 0x8ea45e, low: 0x3d5430, rock: 0x6a6552,
      snowLine: 3000, water: 0x2f5a68, bed: 0x9c9469,
    },
    relief: { scale: 0.00030, height: 540, ridge: 0.26, roughness: 0.40, plateau: 0.52, water: 0.18 },
    props: { trees: 0.72, buildings: 0.72, rocks: 0.20, towers: 0.40, farms: 1.35 },
    drainage: { channels: 0.95, basins: 0.65, bowls: 0.60 },
    civil: {
      coverage: 0.68, scale: 'town', density: 0.74, skyline: 0.18, night: true,
      styles: ['house', 'neighbourhood', 'barn', 'farm', 'school', 'church', 'market',
        'hospital', 'fireStation', 'gasStation', 'windmill', 'waterTower', 'well', 'restaurant',
        'apartment', 'hotel', 'bank', 'cinema'],
    },
    flora: {
      trees: ['broadleaf', 'pine', 'conifer', 'rosewood', 'gulmohar'],
      flowers: ['daffodil', 'whiteLily', 'wild'], grass: 1.30, density: 0.98, treeLine: 2600,
      crops: 1.4,
    },
    roads: { main: 0.78, dirt: 1.20, elevated: 0.06, bridges: 0.70, style: 'country', traffic: 0.65 },
    venues: ['footballStadium', 'golfCourse', 'sportsGround', 'circus', 'concertGround'],
    landmark: ['villageWindmill', 'hilltopChurch', 'countrysideStatue', 'fairground',
      'ruralStadium', 'golfClubhouse', 'stoneCircle'],
    hazards: ['lightning', 'windShear', 'flyingDebris'],
    coaster: {
      deck: 'stone', pylon: 'stoneArch', rail: 0xff3a3a, glow: 0xffb648,
      height: [420, 900], curve: 0.95, width: 1.08, banking: 1.0, loops: 0.60,
      grip: 0.88,
    },
    weather: ['clear', 'brightSun', 'sunrise', 'dawn', 'goldenHour', 'sunset',
      'partlyCloudy', 'floatingClouds', 'suspendedClouds', 'overcast', 'fog', 'fogBank',
      'lightRain', 'heavyRain', 'storm', 'thunderstorm', 'darkClouds'],
    times: ['sunrise', 'morning', 'noon', 'goldenHour', 'dawn', 'sunset', 'afternoon'],
    accent: 0xffd98a, fogTint: 0xcfd6b8,
  }),
];

/* ---------------------------------------------------------------------------
 * RANDOM
 * ------------------------------------------------------------------------
 * Not a location — an instruction. The menu card carries this metadata so the
 * panel can describe it without a special case, and `pickVenue` in game.js
 * treats the id 'random' as "draw one from LOCATIONS with the run seed".
 * ------------------------------------------------------------------------ */
export const RANDOM_LOCATION = {
  id: 'random', name: 'RANDOM LOCATION', short: 'Random', order: -1, difficulty: 1.0,
  desc: 'A different venue every launch, drawn from the full roster with the run seed. Terrain, civilisation, road style, weather and time of day are all decided at the countdown.',
  racing: 'Variable — you find out what you are driving when the world loads.',
  accent: 0xff3a3a, random: true,
};


export const LOCATIONS_BY_ID = Object.fromEntries(LOCATIONS.map((l) => [l.id, l]));

/** Menu order: the six authored venues by `order`, then RANDOM last. */
export const LOCATION_MENU = [
  ...LOCATIONS.slice().sort((a, b) => a.order - b.order).map((l) => l.id),
  'random',
];
