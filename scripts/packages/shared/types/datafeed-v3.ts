import type {
    DatafeedV4,
    DatafeedV4Atis,
    DatafeedV4Controller,
    DatafeedV4FlightPlan,
    DatafeedV4General,
    DatafeedV4Pilot,
    DatafeedV4Prefile,
    DatafeedV4Rating,
} from './datafeed-v4';

export interface DatafeedV3General extends Omit<DatafeedV4General, 'version'> {
    version: 3;
    reload: number;
    update: string;
}

export interface DatafeedV3FlightPlan extends Omit<DatafeedV4FlightPlan, 'cruise_tas' | 'dep_time'> {
    alternate: string;
    cruise_tas: string;
    deptime: string;
    remarks: string;
    route: string;
}

export interface DatafeedV3Pilot extends Omit<DatafeedV4Pilot,
    'ground_speed' | 'pitch' | 'bank' | 'agl' | 'ident_flag' | 'qnh_inhg' | 'on_ground' | 'aircraft_config' | 'flight_plan'
> {
    pilot_rating: number;
    military_rating: number;
    groundspeed: number;
    qnh_i_hg: number;
    flight_plan: DatafeedV3FlightPlan | null;
}

export interface DatafeedV3Controller extends DatafeedV4Controller {
    frequency: string;
    visual_range: number;
}

export interface DatafeedV3Atis extends Omit<DatafeedV4Atis, 'text_atis'> {
    frequency: string;
    visual_range: number;
    atis_code: string;
    text_atis: string[] | null;
}

export interface DatafeedV3Prefile extends Omit<DatafeedV4Prefile, 'flight_plan'> {
    name: string;
    flight_plan: DatafeedV3FlightPlan;
}

export interface DatafeedV3Server {
    ident: string;
    hostname_or_ip: string;
    location: string;
    name: string;
    clients_connection_allowed: number;
    client_connections_allowed: boolean;
    is_sweatbox: boolean;
}

export interface DatafeedV3PilotRating extends Omit<DatafeedV4Rating, 'short' | 'long'> {
    short_name: string;
    long_name: string;
}

export interface DatafeedV3 extends Omit<DatafeedV4, 'general' | 'pilots' | 'controllers' | 'atis' | 'prefiles' | 'pilot_ratings' | 'military_ratings'> {
    general: DatafeedV3General;
    pilots: DatafeedV3Pilot[];
    controllers: DatafeedV3Controller[];
    atis: DatafeedV3Atis[];
    servers: DatafeedV3Server[];
    prefiles: DatafeedV3Prefile[];
    pilot_ratings: DatafeedV3PilotRating[];
    military_ratings: DatafeedV3PilotRating[];
}
