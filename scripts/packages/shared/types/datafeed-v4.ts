export interface DatafeedV4General {
    version: 4;
    update_timestamp: string;
    connected_clients: number;
    unique_users: number;
}

export interface DatafeedV4FlightPlan {
    flight_rules: string;
    aircraft: string;
    aircraft_faa: string;
    aircraft_short: string;
    departure: string;
    arrival: string;
    alternate: string | null;
    cruise_tas: number;
    altitude: string;
    dep_time: string;
    enroute_time: string;
    fuel_time: string;
    remarks: string | null;
    route: string | null;
    revision_id: number;
    assigned_transponder: string;
}

export interface DatafeedV4AircraftLights {
    strobe: boolean | null;
    landing: boolean | null;
    taxi: boolean | null;
    beacon: boolean | null;
    nav: boolean | null;
    logo: boolean | null;
}

export interface DatafeedV4AircraftEngine {
    number: number;
    on: boolean | null;
    rpm_pct: number | null;
    is_reversing: boolean | null;
}

export interface DatafeedV4AircraftConfig {
    gear_down: boolean | null;
    flaps_pct: number | null;
    spoilers_out: boolean | null;
    lights: DatafeedV4AircraftLights;
    engines: DatafeedV4AircraftEngine[];
}

export interface DatafeedV4Pilot {
    cid: number;
    name: string;
    callsign: string;
    server: string;
    pilot_rating: number | null;
    military_rating: number | null;
    latitude: number;
    longitude: number;
    altitude: number;
    ground_speed: number;
    transponder: string;
    heading: number;
    pitch: number;
    bank: number;
    agl: number;
    ident_flag: string;
    qnh_inhg: number;
    qnh_mb: number;
    on_ground: boolean | null;
    aircraft_config: DatafeedV4AircraftConfig;
    flight_plan: DatafeedV4FlightPlan | null;
    logon_time: string;
    last_updated: string;
}

export interface DatafeedV4Controller {
    cid: number;
    name: string;
    callsign: string;
    server: string;
    frequency: string | null;
    facility: number;
    rating: number;
    text_atis: string[] | null;
    logon_time: string;
    last_updated: string;
}

export interface DatafeedV4Atis extends DatafeedV4Controller {
    atis_code: string | null;
    text_atis: string[];
}

export interface DatafeedV4Prefile {
    cid: number;
    name: string | null;
    callsign: string;
    flight_plan: DatafeedV4FlightPlan;
    last_updated: string;
}

export interface DatafeedV4Rating {
    id: number;
    short: string;
    long: string;
}

export interface DatafeedV4 {
    general: DatafeedV4General;
    pilots: DatafeedV4Pilot[];
    controllers: DatafeedV4Controller[];
    atis: DatafeedV4Atis[];
    prefiles: DatafeedV4Prefile[];
    facilities: DatafeedV4Rating[];
    ratings: DatafeedV4Rating[];
    pilot_ratings: DatafeedV4Rating[];
    military_ratings: DatafeedV4Rating[];
}
