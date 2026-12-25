# Living Edmonton

**A miniature Edmonton that runs on the real city's data.** Live Edmonton Transit Service (ETS) vehicles, aircraft around YEG (`CYEG`), road closures/construction, weather, sky, earthquakes, wildlife, and EPCOR underground drainage overlays.

Built on [Living Boston](https://github.com/RealMithrandir/living-boston) by Philip Anderson. Part of [Living World](https://world.pja.fyi).

## Features

- **Real city geometry**: Baked from OpenStreetMap (Geofabrik Alberta), Overture Maps buildings, and open elevation tiles, with landmark material rules for Stantec Tower, JW Marriott, Rogers Place, Alberta Legislature, High Level Bridge, Walterdale Bridge, Muttart Conservatory, Art Gallery of Alberta, City Hall, Commonwealth Stadium, Hotel Macdonald, Royal Alberta Museum, and Telus World of Science.
- **Airport**: Edmonton International Airport (`CYEG` / `YEG`, included inside bounds) with runway thresholds (`02/20`, `12/30`), `groundM: 723`, `geoidM: -21`.
- **Live feeds (keyless)**:
  - **Edmonton Transit Service** (`transit-ets`): Live GTFS-RT vehicle positions joined with static GTFS route names & colours.
  - **Traffic disruptions** (`edmonton-traffic-disruptions`): Active road closures and construction from Open Edmonton Socrata `k4tx-5k8p`.
  - Plus worldwide aircraft, weather, sky/satellites, earthquakes, and iNaturalist wildlife.
- **Under the city** (`L` → Under the city, `U` for underground view):
  - Storm sewer mains (core, EPCOR / `bh8y-pn5j`)
  - Sanitary sewer mains (core, EPCOR / `bh8y-pn5j`)
  - Combined sewer mains (core, EPCOR / `bh8y-pn5j`)
  - LRT tracks & tunnel alignment (`8r95-rjy4`)
  - Regional utility corridors (`qmrk-42wy`)

## Run it

Needs Node 22.12+ (Node 20.19+ also works) and [uv](https://docs.astral.sh/uv/) for the map bake.

```sh
npm install
npm run bake                                          # builds map tiles into web/public/city
python3 tools/build_underground_overlays.py edmonton  # optional: fetch Open Edmonton underground overlays
npm run build
npm start                                             # http://localhost:8787
```

*(Note: to bake into `tiles/edmonton` instead of `web/public`, set `TILES_DIR=tiles/edmonton`.)*

## Attribution & License

- Code is [MIT](LICENSE) (built on Living Boston).
- Contains information licensed under the Open Data Agreement – City of Edmonton.
- Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) and Overture Maps Foundation.
- Not affiliated with or endorsed by the City of Edmonton, Edmonton Transit Service, EPCOR, or any data provider. Not for navigation, safety or travel decisions.
