static String seen = "none";

String greeting = "instance";

void main() {
    seen = "no arguments";
}

void main(String[] args) {
    seen = greeting + " main, " + args.length + " arguments";
}

static String run() {
    return seen;
}
