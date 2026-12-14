export interface SampleSnapshot {
  label: string;
  filename: string;
  csv: string;
}

export const LEFT_SAMPLE: SampleSnapshot = {
  label: "Week 41 supplier catalog",
  filename: "supplier-week-41.csv",
  csv: `sku,product,unit_cost,currency,lead_time_days,active
SKU-1001,Steel bracket,4.25,EUR,14,true
SKU-1002,Aluminum rail,7.80,EUR,21,true
SKU-1003,Copper bushing,3.10,EUR,10,true
SKU-1004,Rubber gasket,1.40,EUR,7,false
SKU-1005,Hex bolt M8,0.85,EUR,5,true
`,
};

export const RIGHT_SAMPLE: SampleSnapshot = {
  label: "Week 42 supplier catalog",
  filename: "supplier-week-42.csv",
  csv: `sku,product,unit_cost,currency,lead_time_days,active
SKU-1001,Steel bracket,4.60,EUR,14,true
SKU-1002,Aluminum rail,7.80,EUR,28,true
SKU-1003,Copper bushing,3.10,EUR,10,false
SKU-1006,Hex nut M8,0.55,EUR,5,true
SKU-1007,Spring washer,0.30,EUR,6,true
`,
};
