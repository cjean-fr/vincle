import { flowContext } from "@vincle/flow/context";

export const fragments = () => flowContext("example").fragments;
export const assets = () => flowContext("example").assets;
export const registerFragment = () => flowContext("example").registerFragment;
