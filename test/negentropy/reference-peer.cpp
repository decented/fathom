#include <iostream>
#include <string>
#include <string_view>
#include <stdexcept>
#include "negentropy.h"
#include "negentropy/storage/Vector.h"
static std::string unhex(const std::string &s) {
  if (s.size() % 2) throw std::runtime_error("hex");
  std::string out;
  for (size_t i=0; i<s.size(); i+=2) out.push_back(static_cast<char>(std::stoul(s.substr(i,2),nullptr,16)));
  return out;
}
static std::string hex(std::string_view s) {
  const char *digits="0123456789abcdef"; std::string out;
  for (unsigned char c:s) {out.push_back(digits[c/16]);out.push_back(digits[c%16]);} return out;
}
int main(int argc,char **argv) {
  try {
    negentropy::storage::Vector storage;
    negentropy::Negentropy engine(storage,argc>1?std::stoull(argv[1]):4096);
    std::string command;
    while(std::cin>>command) {
      if(command=="item") {std::string time,id;std::cin>>time>>id;storage.insert(std::stoull(time),unhex(id));}
      else if(command=="seal") {storage.seal();std::cout<<"ready"<<std::endl;}
      else if(command=="msg") {std::string frame;std::cin>>frame;std::cout<<hex(engine.reconcile(unhex(frame)))<<std::endl;}
      else throw std::runtime_error("command");
    }
  } catch (...) {std::cerr<<"reference-error"<<std::endl;return 1;}
}
