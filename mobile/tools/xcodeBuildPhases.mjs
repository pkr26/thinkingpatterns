import { readFileSync } from "node:fs";
import { join } from "node:path";
import pbxproj from "xcode/lib/parser/pbxproj.js";

function xcodeValue(field) {
  return (field?.value ?? field ?? "").trim().replace(/^"|"$/g, "");
}

export function readAppBuildPhases(projectRoot) {
  const source = readFileSync(join(projectRoot, "ios/MindPattern.xcodeproj/project.pbxproj"), "utf8");
  // Xcode comments can appear between object IDs. Keep quoted paths and build settings intact.
  const uncommented = source.replace(/"(?:\\[\s\S]|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    token => token.startsWith("/") ? " " : token);
  const project = pbxproj.parse(uncommented).project;
  const records = new Map(Object.entries(project.objects).map(([id, record]) => [id.trim(), record]));
  const lookup = ref => records.get(xcodeValue(ref));
  const root = lookup(project.rootObject);
  const target = root.targets.map(lookup).find(item =>
    xcodeValue(item?.name) === "MindPattern" && xcodeValue(item?.productType) === "com.apple.product-type.application"
  );
  if (!target) throw new Error("MindPattern application target is missing");

  const paths = new Map();
  function visit(ref, parentPath) {
    const id = xcodeValue(ref);
    const record = records.get(id);
    if (!record || paths.has(id)) return;
    const tree = xcodeValue(record.sourceTree);
    if (tree !== "<group>" && tree !== "SOURCE_ROOT") return;
    const path = join(tree === "SOURCE_ROOT" ? "ios" : parentPath, xcodeValue(record.path));
    paths.set(id, path);
    for (const child of record.children ?? []) visit(child, path);
  }
  visit(root.mainGroup, "ios");

  const filesByPhase = new Map();
  for (const phase of target.buildPhases.map(lookup)) {
    if (!phase?.files) continue;
    const files = filesByPhase.get(phase.isa) ?? new Set();
    for (const ref of phase.files) {
      const buildFile = lookup(ref);
      if (buildFile?.isa !== "PBXBuildFile" || lookup(buildFile.fileRef)?.isa !== "PBXFileReference") continue;
      const filePath = paths.get(xcodeValue(buildFile.fileRef));
      if (filePath) files.add(filePath);
    }
    filesByPhase.set(phase.isa, files);
  }
  return filesByPhase;
}
