{
  description = "booey";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/7dcdd87373d72e7a2173e4db02e20d3d7f495cfd";
  outputs =
    { nixpkgs, ... }:
    let
      systems = [ "aarch64-darwin" "x86_64-linux" ];
      each = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      # package.json engines: node >=22.18 (type stripping runs the .ts directly)
      nodeOf = pkgs: pkgs.nodejs_24;
    in
    {
      # bin/booey runs the checkout with this node (nix build .#node, a GC root in .node)
      packages = each (pkgs: { node = nodeOf pkgs; });
      # What working on booey needs, loaded by direnv on cd (.envrc); nothing of it is global.
      devShells = each (pkgs: {
        default = pkgs.mkShell { packages = [ (nodeOf pkgs) ]; };
      });
    };
}
