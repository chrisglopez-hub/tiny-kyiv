// Restyle OpenFreeMap "dark" into a deep night-blue city with a glowing Dnipro.
export async function loadStyle() {
  const res = await fetch('https://tiles.openfreemap.org/styles/dark');
  const style = await res.json();
  const name = ['coalesce', ['get', 'name:en'], ['get', 'name_en'], ['get', 'name:latin'], ['get', 'name']];
  const layers = [];
  for (const l of style.layers) {
    const p = (l.paint ||= {});
    const lo = (l.layout ||= {});
    switch (l.id) {
      case 'background': p['background-color'] = '#06080d'; break;
      case 'water': p['fill-color'] = '#0a1b2c'; break;
      case 'waterway': p['line-color'] = '#0d2337'; break;
      case 'landuse_residential': p['fill-color'] = '#0a0d13'; break;
      case 'landcover_wood': case 'landuse_park': delete p['fill-pattern']; p['fill-color'] = '#0a1410'; p['fill-opacity'] = 0.9; break;
      case 'building': p['fill-color'] = '#0f131b'; break;
      case 'highway_minor': p['line-color'] = '#151a24'; break;
      case 'highway_path': p['line-color'] = '#121620'; break;
      case 'highway_major_casing': case 'highway_motorway_casing': p['line-color'] = 'rgba(52,62,84,0.7)'; break;
      case 'highway_major_inner': p['line-color'] = '#141a26'; break;
      case 'highway_major_subtle': p['line-color'] = '#1d2433'; break;
      case 'highway_motorway_subtle': p['line-color'] = '#1d2433'; break;
      case 'railway': case 'railway_minor': case 'railway_transit': p['line-color'] = '#1b2130'; break;
      default: break;
    }
    if (l.type === 'symbol' && lo['text-field']) {
      lo['text-field'] = name;
      if (l.id.startsWith('place')) { p['text-color'] = '#7e8aa3'; p['text-halo-color'] = 'rgba(5,7,12,0.85)'; }
      else if (l.id === 'water_name') { p['text-color'] = '#3f7cb3'; p['text-halo-color'] = 'rgba(5,9,16,0.8)'; }
      else { p['text-color'] = '#56607a'; p['text-halo-color'] = 'rgba(5,7,12,0.85)'; }
    }
    layers.push(l);
  }
  style.layers = layers;
  return style;
}

export function firstSymbolId(map) {
  for (const l of map.getStyle().layers) if (l.type === 'symbol') return l.id;
  return undefined;
}
