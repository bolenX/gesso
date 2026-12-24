import { initializeCanvas } from "ag-psd";
import { BlnM } from "ag-psd/dist/descriptor.js";

// ag-psd defaults to browser canvases. Gesso is headless and always passes raw
// pixel data, so plain buffers stand in for ImageData and canvases are refused.
type CreateImageData = NonNullable<Parameters<typeof initializeCanvas>[2]>;

initializeCanvas(
  () => {
    throw new Error("Gesso uses raw image data; ag-psd should not need a canvas");
  },
  undefined,
  ((width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(width * height * 4), colorSpace: "srgb" })) as unknown as CreateImageData,
);

// Photoshop 2027 saves the blend modes of layer effects by name ("multiply") where older ones used a code
// ("Mltp"). ag-psd only knows the codes, and drops all of a layer's effects when it meets a name.
const BLEND_CODES: Record<string, string> = {
  normal: "Nrml",
  dissolve: "Dslv",
  darken: "Drkn",
  multiply: "Mltp",
  colorBurn: "CBrn",
  lighten: "Lghn",
  screen: "Scrn",
  colorDodge: "CDdg",
  overlay: "Ovrl",
  softLight: "SftL",
  hardLight: "HrdL",
  difference: "Dfrn",
  exclusion: "Xclu",
  hue: "H   ",
  saturation: "Strt",
  color: "Clr ",
  luminosity: "Lmns",
};
const decode = BlnM.decode;
BlnM.decode = (value) => {
  const name = value.split(".")[1] ?? "";
  return decode(BLEND_CODES[name] ? `BlnM.${BLEND_CODES[name]}` : value);
};
