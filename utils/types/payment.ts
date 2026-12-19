export interface PaystackInitializeParams {
  email: string;
  amount: bigint;
  reference: string;
  secretKey: string;
  currency: string;
  callbackUrl?: string;
}

export interface PaystackInitializeResponse {
  status: boolean;
  message: string;
  data?: {
    authorization_url: string;
    access_code: string;
    reference: string;
  };
}

export interface FlutterwaveInitializeParams {
  email: string;
  amount: string;
  currency: string;
  reference: string;
  secretKey: string;
  redirectUrl: string;
  customerName?: string;
  phoneNumber?: string;
}

export interface FlutterwaveInitializeResponse {
  status: "success" | "error";
  message: string;
  data?: {
    link: string;
  };
}
