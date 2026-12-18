export interface GeoCountry {
  iso2: string;
  iso3?: string | null;
  name: string;
}

export interface GeoState {
  id: string;
  stateCode: string;
  name: string;
  type?: string;
}
export interface GeoCity {
  geonameId: number;
  stateCode: string | null;
  name: string;
}

export class LocationError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
