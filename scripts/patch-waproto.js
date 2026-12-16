// WAProto/index.js adalah hasil compile protobufjs (5 MB+) dan terlalu besar
// untuk didorong lewat connector GitHub (HTTP 413). Field
// MemberLabel.showAdminBadge (field 3, bool, mengikuti WAProto.proto)
// disisipkan ke hasil compile itu di sini, dijalankan pretest/prepack,
// supaya tarball npm selalu memuatnya. Idempotent: file yang sudah
// ter-patch tidak diubah lagi.
import { readFile, writeFile } from 'node:fs/promises'

const path = new URL('../WAProto/index.js', import.meta.url)
let source = await readFile(path, 'utf8')

if (!source.includes('showAdminBadge')) {
    const patches = [
        [
            '        MemberLabel.prototype.labelTimestamp = null;\n',
            '        MemberLabel.prototype.labelTimestamp = null;\n        MemberLabel.prototype.showAdminBadge = null;\n'
        ],
        [
            `        Object.defineProperty(MemberLabel.prototype, "_labelTimestamp", {
            get: $util.oneOfGetter($oneOfFields = ["labelTimestamp"]),
            set: $util.oneOfSetter($oneOfFields)
        });
`,
            `        Object.defineProperty(MemberLabel.prototype, "_labelTimestamp", {
            get: $util.oneOfGetter($oneOfFields = ["labelTimestamp"]),
            set: $util.oneOfSetter($oneOfFields)
        });

        // Virtual OneOf for proto3 optional field
        Object.defineProperty(MemberLabel.prototype, "_showAdminBadge", {
            get: $util.oneOfGetter($oneOfFields = ["showAdminBadge"]),
            set: $util.oneOfSetter($oneOfFields)
        });
`
        ],
        [
            `            if (m.labelTimestamp != null && Object.hasOwnProperty.call(m, "labelTimestamp"))
                w.uint32(16).int64(m.labelTimestamp);
            return w;
        };

        MemberLabel.decode`,
            `            if (m.labelTimestamp != null && Object.hasOwnProperty.call(m, "labelTimestamp"))
                w.uint32(16).int64(m.labelTimestamp);
            if (m.showAdminBadge != null && Object.hasOwnProperty.call(m, "showAdminBadge"))
                w.uint32(24).bool(m.showAdminBadge);
            return w;
        };

        MemberLabel.decode`
        ],
        [
            `                case 2: {
                        m.labelTimestamp = r.int64();
                        break;
                    }
                default:`,
            `                case 2: {
                        m.labelTimestamp = r.int64();
                        break;
                    }
                case 3: {
                        m.showAdminBadge = r.bool();
                        break;
                    }
                default:`
        ],
        [
            `            return m;
        };

        MemberLabel.toObject`,
            `            if (d.showAdminBadge != null) {
                m.showAdminBadge = Boolean(d.showAdminBadge);
            }
            return m;
        };

        MemberLabel.toObject`
        ],
        [
            `            return d;
        };

        MemberLabel.prototype.toJSON`,
            `            if (m.showAdminBadge != null && m.hasOwnProperty("showAdminBadge")) {
                d.showAdminBadge = m.showAdminBadge;
                if (o.oneofs)
                    d._showAdminBadge = "showAdminBadge";
            }
            return d;
        };

        MemberLabel.prototype.toJSON`
        ]
    ]
    for (const [anchor, replacement] of patches) {
        const count = source.split(anchor).length - 1
        if (count !== 1) throw new Error(`patch-waproto: anchor ditemukan ${count}x, berhenti: ${anchor.slice(0, 60)}`)
        source = source.replace(anchor, replacement)
    }
    await writeFile(path, source)
    console.log('patch-waproto: showAdminBadge disisipkan ke WAProto/index.js')
}
